import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, exampleConfig, loadConfig, type Config } from './config.ts';
import { openPullRequests, stage, type Stage, type State, type Ticket } from './core/model.ts';
import { ClaudeExecutor } from './executor/claude.ts';
import type { Executor } from './executor/executor.ts';
import { checksFor, preflight } from './preflight.ts';
import { requestStop, Runtime, statePath } from './runtime.ts';
import { GitHubSource } from './sources/github.ts';
import { LocalSource } from './sources/local.ts';
import type { Source } from './sources/source.ts';
import { loadState } from './store.ts';

const USAGE = `batman: a proactive coding agent

  batman init                       write an example ${CONFIG_FILE}
  batman check                      check that Claude, GitHub and the checkout are ready
  batman run                        listen for requests and work on them until interrupted
  batman once                       process what is waiting, finish the work, and exit
      --no-check                    start without checking first (run and once check by default)
  batman ask <request>              ask for work from the command line
      --thread <name>               continue an existing conversation
  batman status                     what needs you, and what is in progress
  batman log                        what happened to each incoming message
  batman stop <ticket>              stop a ticket

  --config <path>                   use another config file
`;

function buildRuntime(config: Config, executor: Executor): Runtime {
  const sources: Source[] = [];
  if (config.sources.local) sources.push(new LocalSource(config.stateDir));
  if (config.sources.github) sources.push(new GitHubSource(config.sources.github, config.pollSeconds));
  const log = (line: string) => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`);
  return new Runtime({ config, sources, executor, log });
}

/** Run the checks and print one line each. */
async function check(config: Config, executor: Executor): Promise<boolean> {
  const { ok, lines } = await preflight(checksFor(config, executor));
  for (const line of lines) console.log(line);
  return ok;
}

/** Refuse to start listening when a request could only end in failure. */
async function ready(config: Config, executor: Executor, skip: boolean | undefined): Promise<void> {
  if (skip) return;
  if (!(await check(config, executor))) throw new Error('batman cannot start: fix the items marked ✗, then run it again.');
}

/** Two agents on one state directory would both answer every request. */
function lock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'runtime.pid');
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8'));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) throw new Error(`batman is already running here (pid ${pid}).`);
  }
  writeFileSync(path, String(process.pid));
  return () => rmSync(path, { force: true });
}

function line(ticket: Ticket, detail?: string): string {
  return `  ${ticket.id}  ${ticket.title}${detail ? `\n      ${detail}` : ''}\n      ${ticket.threads[0]}`;
}

/** What needs a person comes first; a healthy state takes almost no space. */
export function renderStatus(state: State): string {
  const by = new Map<Stage, Ticket[]>();
  for (const ticket of Object.values(state.tickets)) by.set(stage(ticket), [...(by.get(stage(ticket)) ?? []), ticket]);
  const last = (ticket: Ticket) => ticket.reports.findLast((report) => report.kind !== 'progress');
  const out: string[] = [];

  const needs = [
    ...(by.get('needs-answer') ?? []).map((ticket) => line(ticket, `Question: ${last(ticket)?.question}`)),
    ...(by.get('blocked') ?? []).map((ticket) => line(ticket, `Blocked: ${last(ticket)?.summary}`)),
    ...(by.get('failed') ?? []).map((ticket) => line(ticket, `Failed: ${last(ticket)?.summary}`)),
    ...(by.get('review') ?? []).map((ticket) => line(ticket, `Awaiting review: ${openPullRequests(ticket).map((pr) => pr.url).join(' ')}`)),
  ];
  if (needs.length) out.push('Needs you', ...needs, '');

  const working = [...(by.get('working') ?? []), ...(by.get('queued') ?? [])];
  if (working.length) out.push('In progress', ...working.map((ticket) => line(ticket)), '');

  const unsent = state.outbox.filter((item) => !item.sent).length;
  if (unsent) out.push(`${unsent} repl${unsent === 1 ? 'y' : 'ies'} not yet delivered.`, '');

  const idle = by.get('idle')?.length ?? 0;
  const ended = by.get('ended')?.length ?? 0;
  if (!needs.length && !working.length) out.push('Nothing needs you.');
  out.push(`${idle} waiting on events, ${ended} ended.`);
  return out.join('\n');
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      thread: { type: 'string' },
      'no-check': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help) return void console.log(USAGE);

  if (command === 'init') {
    if (existsSync(CONFIG_FILE)) throw new Error(`${CONFIG_FILE} already exists.`);
    writeFileSync(CONFIG_FILE, exampleConfig());
    return void console.log(`Wrote ${CONFIG_FILE}. Edit the repository and the allowed lists before you run batman.`);
  }

  const config = loadConfig(values.config);
  const executor = () => new ClaudeExecutor(config.executor);
  switch (command) {
    case 'check':
      if (!(await check(config, executor()))) process.exitCode = 1;
      return;
    case 'run': {
      const worker = executor();
      await ready(config, worker, values['no-check']);
      const unlock = lock(config.stateDir);
      const abort = new AbortController();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => abort.abort());
      try {
        await buildRuntime(config, worker).run(abort.signal);
      } finally {
        unlock();
      }
      return;
    }
    case 'once': {
      const worker = executor();
      await ready(config, worker, values['no-check']);
      const unlock = lock(config.stateDir);
      try {
        await buildRuntime(config, worker).once();
      } finally {
        unlock();
      }
      return;
    }
    case 'ask': {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('Say what you want done: batman ask "fix the flaky login test"');
      if (!config.sources.local) throw new Error('The local source is off in this config.');
      const thread = new LocalSource(config.stateDir).ask(text, userInfo().username, values.thread);
      return void console.log(`Sent on ${thread}. A running batman picks it up; otherwise run: batman once`);
    }
    case 'status':
      return void console.log(renderStatus(loadState(statePath(config.stateDir))));
    case 'log': {
      const state = loadState(statePath(config.stateDir));
      for (const item of state.dispositions.slice(-30)) {
        const tickets = item.ticketIds.length ? ` ${item.ticketIds.join(', ')}` : '';
        console.log(`${item.at.slice(0, 19)}  ${item.kind}${tickets}  ${item.thread}  ${item.reason}`);
      }
      return;
    }
    case 'stop': {
      const id = rest[0]?.toUpperCase();
      if (!id) throw new Error('Name the ticket: batman stop T1');
      requestStop(config.stateDir, id);
      return void console.log(`Asked to stop ${id}. A running batman applies it; otherwise run: batman once`);
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}
