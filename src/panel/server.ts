import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { usedBy, type Limits } from '../core/limits.ts';
import { stage, tokens, type State, type Ticket } from '../core/model.ts';
import { runningPid } from '../lock.ts';
import { requestStop, statePath } from '../runtime.ts';
import { need, overview } from '../status.ts';
import { loadState } from '../store.ts';
import { Trace, turns, type Traced } from '../trace.ts';

export interface PanelOptions {
  stateDir: string;
  limits: Limits;
  /** 0, or nothing, takes a free port. */
  port?: number;
  now?: () => Date;
}

export interface Panel {
  /** Where to open it. The key is after the #, which a browser never sends in a request line. */
  url: string;
  close(): Promise<void>;
}

/** How many ended tickets the overview lists. The rest are only counted. */
const MOST_ENDED = 20;

const sha256 = (text: string) => createHash('sha256').update(text).digest();

/** Where a person answers a ticket: its GitHub thread, or a command. */
export function replyTo(ticket: Ticket): { url: string } | { command: string } {
  const thread = ticket.threads[0] ?? '';
  const github = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(thread);
  if (ticket.source === 'github' && github) return { url: `https://github.com/${github[1]}/issues/${github[2]}` };
  const name = /^[\w./-]+$/.test(thread) ? thread : `'${thread.replaceAll("'", `'\\''`)}'`;
  return { command: `stoxastic ask --thread ${name} "your reply"` };
}

const row = (ticket: Ticket) => ({ id: ticket.id, title: ticket.title, stage: stage(ticket), end: ticket.end?.reason, tokens: tokens(ticket.usage) });

/** All work at a glance. `lastOf` gives the last thing a ticket's trace recorded. */
export function overviewView(state: State, limits: Limits, now: Date, lastOf: (id: string) => Traced | undefined) {
  const { needs, working, idle, ended, unsent, today } = overview(state, limits, now);
  return {
    needs: needs.map(({ ticket, label, text }) => ({ ...row(ticket), label, text })),
    working: working.map((ticket) => ({ ...row(ticket), last: ticket.running ? lastOf(ticket.id) : undefined })),
    idle: idle.map(row),
    ended: ended
      .toSorted((a, b) => (b.end?.at ?? '').localeCompare(a.end?.at ?? ''))
      .slice(0, MOST_ENDED)
      .map(row),
    endedCount: ended.length,
    unsent,
    today,
  };
}

/** One ticket, with everything its turns did. */
export function ticketView(ticket: Ticket, limits: Limits, events: Traced[]) {
  return {
    ...row(ticket),
    need: need(ticket),
    reply: replyTo(ticket),
    from: ticket.mandate.actor,
    thread: ticket.threads[0],
    createdAt: ticket.createdAt,
    prs: ticket.prs,
    // Against the limit, tokens count from when a person last restarted the work.
    budget: { used: usedBy(ticket), limit: limits.ticketTokens },
    messages: ticket.inputs.map(({ kind, from, text, at, delivered }) => ({ kind, from, text, at, delivered })),
    reports: ticket.reports,
    turns: turns(events),
  };
}

/**
 * A page on this machine that shows the work as it happens. It is a process of
 * its own: it reads the files stoXastic writes, and changes none of them. A
 * stop goes the way `stoxastic stop` does.
 *
 * Nothing but the empty page is served without the key. Workers are closed off
 * from stoXastic's state but can reach services on this machine, so an open
 * panel would hand them that state, and let them stop each other's work.
 */
export async function openPanel(options: PanelOptions): Promise<Panel> {
  const { stateDir, limits, now = () => new Date() } = options;
  const key = randomBytes(24).toString('base64url');
  const expected = sha256(key);
  const trace = new Trace(stateDir);
  const page = readFileSync(join(import.meta.dirname, '../../panel/index.html'), 'utf8');
  // Only the page's own script and style run, whatever text a ticket manages to put on it.
  const hashOf = (tag: string) => `'sha256-${sha256(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(page)?.[1] ?? '').toString('base64')}'`;
  const policy = `default-src 'none'; script-src ${hashOf('script')}; style-src ${hashOf('style')}; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  const common = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

  const allowed = (request: IncomingMessage) => {
    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    return given !== undefined && timingSafeEqual(sha256(given), expected);
  };

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const path = new URL(request.url ?? '/', 'http://panel').pathname;
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { ...common, 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'GET' && path === '/') {
      response.writeHead(200, { ...common, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': policy });
      return void response.end(page);
    }
    if (!path.startsWith('/api/')) return send(404, { error: 'There is nothing here.' });
    if (!allowed(request)) return send(401, { error: 'This address has no valid key.' });

    const state = loadState(statePath(stateDir));
    const running = runningPid(stateDir) !== undefined;
    if (request.method === 'GET' && path === '/api/overview') {
      return send(200, { running, ...overviewView(state, limits, now(), (id) => trace.read(id).at(-1)) });
    }
    const [, id = '', stop] = /^\/api\/tickets\/(T\d+)(\/stop)?$/.exec(path) ?? [];
    const ticket = Object.hasOwn(state.tickets, id) ? state.tickets[id] : undefined;
    if (!ticket) return send(404, { error: 'There is no such ticket.' });
    if (request.method === 'GET' && !stop) return send(200, { running, ...ticketView(ticket, limits, trace.read(id)) });
    if (request.method === 'POST' && stop) {
      if (ticket.state === 'ended') return send(409, { error: `${id} has already ended.` });
      requestStop(stateDir, id);
      return send(202, { running });
    }
    return send(405, { error: 'That cannot be done here.' });
  };

  const server = createServer((request, response) => {
    try {
      handle(request, response);
    } catch (error) {
      // A file caught halfway through being written reads fine on the next try.
      if (!response.headersSent) response.writeHead(500, { ...common, 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' ? new Error(`Port ${options.port} is in use. Name another with --port, or leave it out for a free one.`) : error));
    // Loopback only: nothing outside this machine can reach it.
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/#${key}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
