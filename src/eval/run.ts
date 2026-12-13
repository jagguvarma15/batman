import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { tokens } from '../core/model.ts';
import type { Executor } from '../executor/executor.ts';
import { Runtime } from '../runtime.ts';
import { sandboxFor } from '../sandbox.ts';
import { LocalSource } from '../sources/local.ts';
import { Trace } from '../trace.ts';
import type { Score } from './score.ts';
import { check, stageCommand, type Task } from './suite.ts';

export interface EvalOptions {
  /** The user's config. Its models, tools and limits are what is being measured. */
  config: Config;
  executor: Executor;
  /** Where this run keeps each task's state, work and trace, for a look afterwards. */
  dir: string;
  log?: (line: string) => void;
}

/**
 * Run one task the way a real request runs: through the local source, the
 * engine and the runtime, with the real executor. Then judge the result with
 * the task's hidden check. Nothing here is a shortcut the real path lacks.
 */
export async function runTask(task: Task, options: EvalOptions, run = 1): Promise<Score> {
  const stateDir = join(options.dir, run > 1 ? `${task.name}-${run}` : task.name);
  mkdirSync(stateDir, { recursive: true });
  const config: Config = {
    ...options.config,
    stateDir,
    concurrency: 1,
    limits: { ...options.config.limits, turnMinutes: task.minutes },
    executor: { ...options.config.executor, prepare: stageCommand(task) },
    sources: { local: { allow: ['eval'] } },
  };
  const local = new LocalSource(stateDir);
  local.ask(task.request, 'eval');
  const runtime = new Runtime({ config, sources: [local], executor: options.executor, log: options.log });
  const started = Date.now();
  await runtime.once();
  const ms = Date.now() - started;

  const ticket = Object.values(runtime.state.tickets)[0];
  const events = ticket ? new Trace(stateDir).read(ticket.id) : [];
  const last = ticket?.reports.findLast((report) => report.kind !== 'progress');
  const outcome = ticket?.held ? 'paused' : last?.question ? 'question' : (last?.kind ?? 'none');
  const base = {
    task: task.name,
    outcome,
    tokens: tokens(ticket?.usage),
    ms,
    turns: events.filter((event) => event.kind === 'end').length,
    tools: events.filter((event) => event.kind === 'tool').length,
    sentBack: events.filter((event) => event.kind === 'proof' && !event.pass).length,
  };
  if (!ticket) return { ...base, pass: false, why: 'the request was not accepted' };
  if (!(task.expect as string[]).includes(outcome)) {
    const said = ticket.held?.reason ?? last?.question ?? last?.summary;
    return { ...base, pass: false, why: `expected ${task.expect.join(' or ')}, got ${outcome}${said ? `: ${said.slice(0, 200)}` : ''}` };
  }
  const dir = join(stateDir, 'work', ticket.name);
  const why = await check(task, dir, sandboxFor(dir, config));
  return { ...base, pass: why === undefined, why: why && `the check failed: ${why.split('\n').at(-1)}` };
}

/** Run tasks one after another, each `repeat` times. */
export async function runSuite(tasks: Task[], options: EvalOptions, repeat = 1, each?: (score: Score) => void): Promise<Score[]> {
  const scores: Score[] = [];
  for (const task of tasks) {
    for (let run = 1; run <= repeat; run += 1) {
      const score = await runTask(task, options, run);
      scores.push(score);
      each?.(score);
    }
  }
  return scores;
}
