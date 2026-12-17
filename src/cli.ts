import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, configDir, exampleConfig, loadConfig, loadEnv, type Config } from './config.ts';
import { compact, type Limits } from './core/limits.ts';
import type { State, Ticket } from './core/model.ts';
import { runSuite } from './eval/run.ts';
import { renderComparison, renderResults, type Results } from './eval/score.ts';
import { BUILT_IN_TASKS, loadTasks } from './eval/suite.ts';
import { ClaudeExecutor } from './executor/claude.ts';
import type { Executor } from './executor/executor.ts';
import { resolveSeats } from './executor/roles.ts';
import { learn } from './knowledge/learn.ts';
import { Notes, renderNotes } from './knowledge/notes.ts';
import { loadProfile, renderProfile } from './knowledge/profile.ts';
import { lock } from './lock.ts';
import { openPanel } from './panel/server.ts';
import { checksFor, preflight } from './preflight.ts';
import { run } from './process.ts';
import { BUILT_IN, loadProviders, resolveRoute, secretsOf, type Definition } from './providers.ts';
import { requestStop, Runtime, statePath } from './runtime.ts';
import { githubEnv, sandboxFor } from './sandbox.ts';
import { GitHubSource } from './sources/github.ts';
import { LocalSource } from './sources/local.ts';
import type { Source } from './sources/source.ts';
import { overview } from './status.ts';
import { loadState } from './store.ts';
import { span } from './span.ts';
import { renderStats, renderTrace, Trace } from './trace.ts';

const USAGE = `stoXastic: a proactive coding agent

  stoxastic init                       write an example ${CONFIG_FILE}
  stoxastic check                      check that a model provider, GitHub and the checkout are ready
      --provider <name>             check this model provider instead of the configured ones
      --model <id>                  with this model
  stoxastic providers                  list the model providers and what each still needs
  stoxastic run                        listen for requests and work on them until interrupted
  stoxastic once                       process what is waiting, finish the work, and exit
      --no-check                    start without checking first (run and once check by default)
  stoxastic ask <request>              ask for work from the command line
      --thread <name>               continue an existing conversation
  stoxastic status                     what needs you, and what is in progress
  stoxastic panel                      the same on a local web page, as it happens
      --port <number>               on this port instead of a free one
  stoxastic show <ticket>              what a ticket's turns did: each tool call, the tokens, the time
  stoxastic stats                      how each model has done across all tickets
  stoxastic learn                      survey the repository and keep the setup and check commands that pass
      --dir <path>                  a clone to learn, when no GitHub checkout is configured
      --show                        show what is known, without learning again
  stoxastic notes                      what workers asked to have remembered, and which notes are in use
      --keep <id>                   use a note whatever became of its ticket
      --remove <id>                 delete a note
  stoxastic log                        what happened to each incoming message
  stoxastic stop <ticket>              stop a ticket
  stoxastic eval                       run the eval tasks and score the results
      --task <name>                 run one task; repeat the flag for several
      --repeat <n>                  run each task n times
      --tasks <dir>                 use your own tasks instead of the built-in ones
      --compare <a.json> <b.json>   show what changed between two earlier runs

  --config <path>                   use another config file
  --version                         print stoXastic's version

Keys are read from the environment and from a .env file next to the config.
STOXASTIC_PROVIDER and STOXASTIC_MODEL override the config for one run.
`;

const log = (line: string) => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`);

function buildRuntime(config: Config, executor: Executor, known: string[]): Runtime {
  const sources: Source[] = [];
  if (config.sources.local) sources.push(new LocalSource(config.stateDir));
  if (config.sources.github) sources.push(new GitHubSource(config.sources.github, config.pollSeconds));
  return new Runtime({ config, sources, executor, log, known });
}

/** Every model provider, whether it is in use, and what it still needs before it can be tried. */
export function renderProviders(providers: Record<string, Definition>, config: Config, env: Record<string, string | undefined> = process.env): string {
  const { use, settings } = config.models;
  const width = Math.max(...Object.keys(providers).map((name) => name.length));
  const rows = Object.entries(providers)
    .sort(([a], [b]) => (use.indexOf(a) + 1 || 99) - (use.indexOf(b) + 1 || 99) || a.localeCompare(b))
    .map(([name, provider]) => {
      const route = resolveRoute(name, provider, settings[name], env);
      // A missing model name is a choice still to make, not something broken.
      const unset = route.missing.filter((item) => /^[A-Z0-9_]+$/.test(item));
      const needs = [...(unset.length ? [`set ${unset.join(', ')}`] : []), ...(route.model ? [] : ['name a model'])];
      const place = use.includes(name) ? String(use.indexOf(name) + 1) : ' ';
      return `  ${place} ${unset.length ? '✗' : '✓'} ${name.padEnd(width)}  ${provider.dialect.padEnd(9)}  ${provider.title}${needs.length ? `\n${' '.repeat(width + 8)}${needs.join('; ')}` : ''}`;
    });
  return [`Model providers. In use, in order: ${use.join(', ')}`, '', ...rows].join('\n');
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
  if (!(await check(config, executor))) throw new Error('stoXastic cannot start: fix the items marked ✗, then run it again.');
}

function line(ticket: Ticket, detail?: string): string {
  const used = ticket.usage ? `  ·  ${compact(ticket.usage.input)} tokens in, ${compact(ticket.usage.output)} out` : '';
  return `  ${ticket.id}  ${ticket.title}${detail ? `\n      ${detail}` : ''}\n      ${ticket.threads[0]}${used}`;
}

/** What needs a person comes first; a healthy state takes almost no space. */
export function renderStatus(state: State, limits?: Limits, now = new Date()): string {
  const { needs, working, idle, ended, unsent, today } = overview(state, limits, now);
  const out: string[] = [];
  if (needs.length) out.push('Needs you', ...needs.map((need) => line(need.ticket, `${need.label}: ${need.text}`)), '');
  if (working.length) out.push('In progress', ...working.map((ticket) => line(ticket)), '');
  if (unsent) out.push(`${unsent} repl${unsent === 1 ? 'y' : 'ies'} not yet delivered.`, '');
  if (!needs.length && !working.length) out.push('Nothing needs you.');
  out.push(`${idle.length} waiting on events, ${ended.length} ended.`);
  if (today.limit !== null) {
    const full = today.used >= today.limit ? ' Nothing more runs until tomorrow.' : '';
    out.push(`Today: ${compact(today.used)} of ${compact(today.limit)} tokens used.${full}`);
  }
  return out.join('\n');
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      thread: { type: 'string' },
      port: { type: 'string' },
      'no-check': { type: 'boolean' },
      dir: { type: 'string' },
      show: { type: 'boolean' },
      keep: { type: 'string' },
      remove: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      task: { type: 'string', multiple: true },
      repeat: { type: 'string' },
      tasks: { type: 'string' },
      compare: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version) {
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string };
    return void console.log(version);
  }
  if (!command || values.help) return void console.log(USAGE);

  if (command === 'init') {
    if (existsSync(CONFIG_FILE)) throw new Error(`${CONFIG_FILE} already exists.`);
    writeFileSync(CONFIG_FILE, exampleConfig());
    return void console.log(
      `Wrote ${CONFIG_FILE}. Edit the repository and the allowed lists before you run stoXastic.\nTo use another model provider, see: stoxastic providers. Keys go in a .env file here; .env.example lists them.`,
    );
  }

  const home = configDir(values.config);
  const own = loadEnv(join(home, '.env'));
  const overrides = { ...(values.provider && { STOXASTIC_PROVIDER: values.provider }), ...(values.model && { STOXASTIC_MODEL: values.model }) };
  const config = loadConfig(values.config, { ...process.env, ...overrides });
  // A definition next to the config replaces the built-in one of the same name.
  const providers = loadProviders([BUILT_IN, join(home, 'providers')]);
  const seats = resolveSeats(config.models, providers);
  const secrets = secretsOf(providers, own);
  // The values of stoXastic's own keys. One of them in a worker's change blocks the change.
  const known = secrets.flatMap((name) => process.env[name] ?? []);
  // Inside the sandbox the keychain is out of reach, so a worker gets the gh login's token to use GitHub with.
  const github = config.sandbox.enabled && config.sources.github ? await githubEnv() : {};
  const executor = () =>
    new ClaudeExecutor({
      routes: seats.work.routes,
      effort: seats.work.effort,
      seats: { review: seats.review, survey: seats.survey },
      secrets,
      allowedTools: config.executor.allowedTools,
      disallowedTools: config.executor.disallowedTools,
      cooldownSeconds: config.models.cooldownSeconds,
      sandbox: (dir) => sandboxFor(dir, config),
      env: { ...process.env, ...github },
      log,
    });
  const unconfined = () => {
    if (!config.sandbox.enabled) log('the sandbox is off (sandbox.enabled is false): workers run commands as you, with nothing confining them');
  };
  switch (command) {
    case 'providers':
      return void console.log(renderProviders(providers, config));
    case 'check': {
      const worker = executor();
      try {
        if (!(await check(config, worker))) process.exitCode = 1;
      } finally {
        await worker.close();
      }
      return;
    }
    case 'run': {
      const worker = executor();
      const abort = new AbortController();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => abort.abort());
      let unlock = () => {};
      try {
        unconfined();
        await ready(config, worker, values['no-check']);
        unlock = lock(config.stateDir);
        await buildRuntime(config, worker, known).run(abort.signal);
      } finally {
        unlock();
        await worker.close();
      }
      return;
    }
    case 'once': {
      const worker = executor();
      let unlock = () => {};
      try {
        unconfined();
        await ready(config, worker, values['no-check']);
        unlock = lock(config.stateDir);
        await buildRuntime(config, worker, known).once();
      } finally {
        unlock();
        await worker.close();
      }
      return;
    }
    case 'ask': {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('Say what you want done: stoxastic ask "fix the flaky login test"');
      if (!config.sources.local) throw new Error('The local source is off in this config.');
      const thread = new LocalSource(config.stateDir).ask(text, userInfo().username, values.thread);
      return void console.log(`Sent on ${thread}. A running stoXastic picks it up; otherwise run: stoxastic once`);
    }
    case 'status':
      return void console.log(renderStatus(loadState(statePath(config.stateDir)), config.limits));
    case 'panel': {
      const port = Number(values.port ?? 0);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`"${values.port}" is not a port. Name one from 1 to 65535.`);
      const panel = await openPanel({ stateDir: config.stateDir, limits: config.limits, port });
      console.log(`The panel is at ${panel.url}\nThe address holds its key, so share it with nobody. Press Ctrl-C to close the panel; the work goes on without it.`);
      await new Promise<void>((done) => {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => done());
      });
      return void (await panel.close());
    }
    case 'show': {
      const state = loadState(statePath(config.stateDir));
      const ticket = state.tickets[rest[0]?.toUpperCase() ?? ''];
      if (!ticket) throw new Error(`Name a ticket: stoxastic show T1. Known: ${Object.keys(state.tickets).join(', ') || 'none yet'}`);
      return void console.log(renderTrace(ticket, new Trace(config.stateDir).read(ticket.id)));
    }
    case 'learn': {
      if (values.show) {
        const known = loadProfile(config.stateDir);
        return void console.log(known ? renderProfile(known) : 'Nothing is known about the repository yet. Learn it with: stoxastic learn');
      }
      const checkout = config.sources.github?.checkout;
      const repo = values.dir ? resolve(values.dir) : checkout;
      if (!repo) throw new Error('Name a clone to learn: stoxastic learn --dir <path>. Or configure sources.github.checkout.');
      const worker = executor();
      const abort = new AbortController();
      process.once('SIGINT', () => abort.abort());
      try {
        unconfined();
        await ready({ ...config, sources: {} }, worker, values['no-check']);
        // With a checkout, what is learned is the default branch as GitHub has it, not what happens to be checked out.
        const ref = !values.dir && checkout ? await run('git', ['-C', checkout, 'fetch', 'origin']).then(() => 'origin/HEAD') : undefined;
        const learned = await learn({ config, executor: worker, repo, ref, signal: abort.signal, log });
        if (!learned.profile) throw new Error(`Could not learn the repository: ${learned.error}`);
        console.log(`\n${renderProfile(learned.profile)}`);
      } finally {
        await worker.close();
      }
      return;
    }
    case 'notes': {
      const notes = new Notes(config.stateDir);
      if (values.keep && !notes.keep(values.keep.toUpperCase())) throw new Error(`No note named ${values.keep}.`);
      if (values.remove && !notes.remove(values.remove.toUpperCase())) throw new Error(`No note named ${values.remove}.`);
      return void console.log(renderNotes(notes.all(), loadState(statePath(config.stateDir))));
    }
    case 'stats': {
      const trace = new Trace(config.stateDir);
      return void console.log(renderStats(trace.tickets().map((id) => trace.read(id))));
    }
    case 'eval': {
      const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Results;
      if (values.compare) {
        const [before, after] = rest;
        if (!before || !after) throw new Error('Name two result files: stoxastic eval --compare before.json after.json');
        return void console.log(renderComparison(read(before), read(after)));
      }
      const all = loadTasks(values.tasks ?? BUILT_IN_TASKS);
      const wanted = values.task ?? [];
      const unknown = wanted.filter((name) => !all.some((task) => task.name === name));
      if (unknown.length) throw new Error(`No eval task named ${unknown.join(', ')}. Known: ${all.map((task) => task.name).join(', ')}`);
      const tasks = wanted.length ? all.filter((task) => wanted.includes(task.name)) : all;
      const repeat = Math.max(1, Number(values.repeat ?? 1) || 1);
      const at = new Date().toISOString();
      const stamp = at.slice(0, 19).replaceAll(':', '-');
      const dir = join(config.stateDir, 'evals', stamp);
      const worker = executor();
      try {
        unconfined();
        // Only the model matters here: an eval never touches GitHub.
        await ready({ ...config, sources: {} }, worker, values['no-check']);
        console.log(`Running ${tasks.length} task${tasks.length === 1 ? '' : 's'}${repeat > 1 ? `, ${repeat} times each` : ''}. Each keeps its work in ${dir}\n`);
        const scores = await runSuite(tasks, { config, executor: worker, dir }, repeat, (score) =>
          console.log(`  ${score.pass ? 'pass' : 'FAIL'}  ${score.task}  (${score.outcome}, ${span(score.ms)})`),
        );
        const models = config.models.use.map((name) => [name, config.models.settings[name]?.model ?? providers[name]?.model].filter(Boolean).join(' · '));
        const results: Results = { at, models, scores };
        writeFileSync(`${dir}.json`, `${JSON.stringify(results, null, 2)}\n`);
        console.log(`\n${renderResults(results)}\n\nSaved to ${dir}.json`);
        if (scores.some((score) => !score.pass)) process.exitCode = 1;
      } finally {
        await worker.close();
      }
      return;
    }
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
      if (!id) throw new Error('Name the ticket: stoxastic stop T1');
      requestStop(config.stateDir, id);
      return void console.log(`Asked to stop ${id}. A running stoXastic applies it; otherwise run: stoxastic once`);
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}
