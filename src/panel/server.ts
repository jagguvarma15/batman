import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { loadChange } from '../change.ts';
import type { Limits } from '../core/limits.ts';
import { runningPid } from '../lock.ts';
import { requestStop, statePath } from '../runtime.ts';
import { loadState } from '../store.ts';
import { Trace } from '../trace.ts';
import { changeView, overviewView, statsView, ticketView } from './view.ts';

export interface PanelOptions {
  stateDir: string;
  limits: Limits;
  /** 0, or nothing, takes a free port. */
  port?: number;
  now?: () => Date;
  /** Where the built app is. */
  app?: string;
}

export interface Panel {
  /** Where to open it. The key is after the #, which a browser never sends in a request line. */
  url: string;
  close(): Promise<void>;
}

const APP = join(import.meta.dirname, '../../panel/dist');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

/**
 * Only the app's own files run or load, whatever text a ticket manages to put
 * on the page, and nothing comes from or goes to anywhere else.
 */
const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** An address inside the app. The app itself shows the right screen for it. */
const SCREEN = /^\/(insights|t\/T\d+(\/(changes|time|messages))?)?$/;

const sha256 = (text: string) => createHash('sha256').update(text).digest();

interface File {
  type: string;
  body: Buffer;
}

/** Every file of the built app, by the path it is asked for. What is not in here is never served. */
function loadApp(dir: string): Map<string, File> {
  if (!existsSync(join(dir, 'index.html'))) throw new Error('The panel has not been built. In a clone of stoXastic, run: npm install && npm run build:panel');
  const files = new Map<string, File>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const type = TYPES[extname(entry.name)];
    if (!entry.isFile() || !type) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(`/${path.slice(dir.length + 1).replaceAll('\\', '/')}`, { type, body: readFileSync(path) });
  }
  return files;
}

/**
 * A page on this machine that shows the work as it happens. It is a process of
 * its own: it reads the files stoXastic writes, and changes none of them. A
 * stop goes the way `stoxastic stop` does.
 *
 * Nothing but the empty app is served without the key. Workers are closed off
 * from stoXastic's state but can reach services on this machine, so an open
 * panel would hand them that state, and let them stop each other's work.
 */
export async function openPanel(options: PanelOptions): Promise<Panel> {
  const { stateDir, limits, now = () => new Date() } = options;
  const key = randomBytes(24).toString('base64url');
  const expected = sha256(key);
  const trace = new Trace(stateDir);
  const app = loadApp(options.app ?? APP);
  const common = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': POLICY };

  const allowed = (request: IncomingMessage) => {
    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    return given !== undefined && timingSafeEqual(sha256(given), expected);
  };

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const path = new URL(request.url ?? '/', 'http://panel').pathname;
    const send = (status: number, body: unknown) => {
      const text = JSON.stringify(body);
      // Most of the time nothing has changed since the page last asked, and it is told only that.
      const tag = `"${sha256(text).toString('base64url')}"`;
      const same = status === 200 && request.headers['if-none-match'] === tag;
      response.writeHead(same ? 304 : status, { ...common, 'cache-control': 'no-store', 'content-type': 'application/json', etag: tag });
      response.end(same ? undefined : text);
    };
    const file = request.method === 'GET' ? app.get(SCREEN.test(path) ? '/index.html' : path) : undefined;
    if (file) {
      // A built file's name changes with its content. The page that names them must always be fresh.
      const lasting = path.startsWith('/assets/');
      response.writeHead(200, { ...common, 'cache-control': lasting ? 'max-age=31536000, immutable' : 'no-store', 'content-type': file.type });
      return void response.end(file.body);
    }
    if (!path.startsWith('/api/')) return send(404, { error: 'There is nothing here.' });
    if (!allowed(request)) return send(401, { error: 'This address has no valid key.' });

    const running = runningPid(stateDir) !== undefined;
    if (request.method === 'GET' && path === '/api/stats') return send(200, statsView(trace.tickets().map((id) => trace.read(id)), now()));
    const state = loadState(statePath(stateDir));
    if (request.method === 'GET' && path === '/api/overview') return send(200, overviewView(state, limits, now(), running, (id) => trace.read(id)));

    const [, id = '', part] = /^\/api\/tickets\/(T\d+)(?:\/(stop|change))?$/.exec(path) ?? [];
    const ticket = Object.hasOwn(state.tickets, id) ? state.tickets[id] : undefined;
    if (!ticket) return send(404, { error: 'There is no such ticket.' });
    if (request.method === 'GET' && !part) return send(200, ticketView(ticket, limits, running, trace.read(id), loadChange(stateDir, id) !== undefined));
    if (request.method === 'GET' && part === 'change') return send(200, changeView(loadChange(stateDir, id), trace.read(id)));
    if (request.method === 'POST' && part === 'stop') {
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
      if (!response.headersSent) response.writeHead(500, { ...common, 'cache-control': 'no-store', 'content-type': 'application/json' });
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
