import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pinModel, upstreamHeaders } from './anthropic.ts';
import { estimateTokens, fromChatResponse, streamToAnthropic, toChatRequest, type Extras, type MessagesRequest, type Quirks } from './openai.ts';
import { frame } from './sse.ts';

/** A model provider the router can send requests to. */
export interface Upstream {
  name: string;
  /** The API the provider speaks. The worker always speaks Anthropic's. */
  dialect: 'anthropic' | 'openai';
  baseUrl: string;
  key?: string;
  auth: 'bearer' | 'x-api-key';
  model: string;
  smallModel?: string;
  /** Send the model name the worker asked for, rather than pinning it to `model`. */
  passModel: boolean;
  quirks: Quirks;
  headers: Record<string, string>;
}

/** Why a provider could not serve the last request. */
export interface Failure {
  kind: 'auth' | 'quota' | 'unreachable' | 'server' | 'rejected';
  detail: string;
}

/** One turn's permission to use one provider through the router. */
export interface Grant {
  baseUrl: string;
  /** What the worker authenticates with. It is worthless outside this machine and after `revoke`. */
  token: string;
  /** The failure of the most recent request, if it failed. */
  failure(): Failure | undefined;
  /** Called when a failure cannot get better by trying again: a refused key, or nobody listening. */
  onFatal(listener: () => void): void;
  revoke(): void;
}

interface Held {
  upstream: Upstream;
  failure?: Failure;
  fatal: Array<() => void>;
}

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const anthropicError = (type: string, message: string) => ({ type: 'error', error: { type, message } });

function errorType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 400 || status === 413 || status === 422) return 'invalid_request_error';
  if (status === 503 || status === 529) return 'overloaded_error';
  return 'api_error';
}

function failureKind(status: number): Failure['kind'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'quota';
  if (status >= 500) return 'server';
  return 'rejected';
}

/** The provider's own words for what went wrong, from either API's error shape. */
function upstreamMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const message = typeof parsed.error === 'string' ? parsed.error : (parsed.error?.message ?? parsed.message);
    if (message) return message;
  } catch {}
  return body.trim().slice(0, 500) || 'no details given';
}

/**
 * The model router: a local server that speaks the Anthropic Messages API to
 * workers and forwards each request to a provider, translating when the
 * provider speaks the Chat Completions API. Provider keys stay in this
 * process. A worker holds only a token that is good for its own turn.
 */
export class Router {
  private server?: Server;
  private starting?: Promise<string>;
  private grants = new Map<string, Held>();
  private extras: Extras = new Map();

  /** Listen on a free local port, once. Resolves with the address workers use. */
  private start(): Promise<string> {
    this.starting ??= new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        this.handle(request, response).catch((error) => {
          if (!response.headersSent) send(response, 500, anthropicError('api_error', error instanceof Error ? error.message : String(error)));
          else response.end();
        });
      });
      server.once('error', reject);
      // Loopback only: nothing outside this machine can reach it.
      server.listen(0, '127.0.0.1', () => {
        // The router alone never keeps stoXastic alive.
        server.unref();
        this.server = server;
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      });
    });
    return this.starting;
  }

  async grant(upstream: Upstream): Promise<Grant> {
    const baseUrl = await this.start();
    const token = randomBytes(32).toString('hex');
    const held: Held = { upstream, fatal: [] };
    // Tokens are kept and looked up by hash, so the lookup's timing says nothing about a token.
    this.grants.set(digest(token), held);
    return {
      baseUrl,
      token,
      failure: () => held.failure,
      onFatal: (listener) => void held.fatal.push(listener),
      revoke: () => void this.grants.delete(digest(token)),
    };
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.starting = undefined;
    this.grants.clear();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private held(request: IncomingMessage): Held | undefined {
    const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const token = bearer ?? request.headers['x-api-key'];
    return typeof token === 'string' ? this.grants.get(digest(token)) : undefined;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const held = this.held(request);
    if (!held) return send(response, 401, anthropicError('authentication_error', 'This token is not valid for the stoXastic model router.'));
    const { upstream } = held;
    const url = new URL(request.url ?? '/', 'http://router');
    const path = url.pathname.replace(/\/+$/, '');

    if (request.method === 'GET' && path === '/v1/models') {
      const ids = [...new Set([upstream.model, upstream.smallModel].filter((id) => id !== undefined))];
      const data = ids.map((id) => ({ type: 'model', id, display_name: id, created_at: '2025-01-01T00:00:00Z' }));
      return send(response, 200, { data, has_more: false, first_id: ids[0], last_id: ids.at(-1) });
    }
    const counting = path === '/v1/messages/count_tokens';
    if (request.method !== 'POST' || (path !== '/v1/messages' && !counting)) {
      return send(response, 404, anthropicError('not_found_error', `The stoXastic model router has no ${request.method} ${path}.`));
    }

    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    const redact = (text: string) => (upstream.key ? text.replaceAll(upstream.key, '[key]') : text);
    // Counting is a convenience; only a real request says whether the provider works.
    const fail = (failure: Failure) => {
      if (counting) return;
      held.failure = failure;
      if (failure.kind === 'auth' || failure.kind === 'unreachable') for (const listener of held.fatal) listener();
    };

    let reply: Response;
    try {
      if (upstream.dialect === 'openai') {
        const asked = JSON.parse(body.toString('utf8')) as MessagesRequest;
        if (counting) return send(response, 200, { input_tokens: estimateTokens(asked) });
        const model = upstream.smallModel && asked.model === upstream.smallModel ? upstream.smallModel : upstream.model;
        reply = await fetch(`${upstream.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: upstreamHeaders(upstream, request.headers),
          body: JSON.stringify(toChatRequest(asked, model, upstream.quirks, this.extras)),
          signal: abort.signal,
        });
        if (reply.ok) {
          held.failure = undefined;
          if (!asked.stream) return send(response, 200, fromChatResponse((await reply.json()) as Record<string, unknown>, model, this.extras));
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          try {
            for await (const event of streamToAnthropic(reply.body ?? emptyStream(), model, this.extras)) response.write(event);
          } catch (error) {
            // The reply has started, so the failure can only be told inside the stream.
            if (!abort.signal.aborted) response.write(frame('error', anthropicError('api_error', redact(reason(error)))));
          }
          this.trim();
          return void response.end();
        }
      } else {
        reply = await fetch(`${upstream.baseUrl}${path}${url.search}`, {
          method: 'POST',
          headers: upstreamHeaders(upstream, request.headers),
          body: new Uint8Array(pinModel(body, upstream)),
          signal: abort.signal,
        });
        // Not every Anthropic-speaking server can count; an estimate keeps the worker going.
        if (counting && [404, 405, 501].includes(reply.status)) {
          return send(response, 200, { input_tokens: estimateTokens(JSON.parse(body.toString('utf8')) as MessagesRequest) });
        }
        if (reply.ok) {
          if (!counting) held.failure = undefined;
          response.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' });
          for await (const chunk of reply.body ?? emptyStream()) response.write(chunk);
          return void response.end();
        }
      }
    } catch (error) {
      if (abort.signal.aborted) return void response.end();
      const detail = `${upstream.name} could not be reached at ${upstream.baseUrl}: ${redact(reason(error))}`;
      fail({ kind: 'unreachable', detail });
      return send(response, 502, anthropicError('api_error', detail));
    }

    // The provider refused. Keep its status, so the worker retries what is worth retrying and nothing else.
    const message = redact(upstreamMessage(await reply.text()));
    fail({ kind: failureKind(reply.status), detail: `${upstream.name} answered ${reply.status}: ${message}` });
    const retry = reply.headers.get('retry-after');
    send(response, reply.status, anthropicError(errorType(reply.status), message), retry ? { 'retry-after': retry } : {});
  }

  /** Tool-call extras are only needed while their conversation is live; keep the newest. */
  private trim(): void {
    for (const id of this.extras.keys()) {
      if (this.extras.size <= 5000) break;
      this.extras.delete(id);
    }
  }
}

async function* emptyStream(): AsyncGenerator<Uint8Array> {}

function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // A refused connection hides its reason in the cause, sometimes one level further down.
  const cause = error.cause as { code?: string; message?: string; errors?: Array<{ code?: string; message?: string }> } | undefined;
  const detail = cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message;
  return detail ? `${error.message} (${detail})` : error.message;
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}
