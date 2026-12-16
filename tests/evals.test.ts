import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import type { Report } from '../src/core/model.ts';
import { runSuite, runTask } from '../src/eval/run.ts';
import { renderComparison, renderResults, type Results, type Score } from '../src/eval/score.ts';
import { check, loadTasks, stageCommand, type Task } from '../src/eval/suite.ts';
import type { Executor, Turn, TurnResult } from '../src/executor/executor.ts';
import { run } from '../src/process.ts';

const tasks = loadTasks();
const named = (name: string) => tasks.find((task) => task.name === name)!;

/** Lay a task's repository out in a fresh directory, the way an eval run does. */
async function staged(task: Task): Promise<string> {
  const dir = join(mkdtempSync(join(tmpdir(), 'stoxastic-eval-')), 'repo');
  await run('sh', ['-c', stageCommand(task)], { env: { ...process.env, STOXASTIC_DIR: dir } });
  return dir;
}

test('the built-in suite covers code changes and the judgement calls around them', () => {
  assert.ok(tasks.length >= 10);
  const expected = new Set(tasks.flatMap((task) => task.expect));
  for (const outcome of ['ready', 'dropped', 'question', 'blocked']) assert.ok(expected.has(outcome as never), `a task expects ${outcome}`);
  for (const task of tasks) assert.ok(existsSync(join(task.dir, 'check.sh')), `${task.name} has a check`);
});

for (const task of tasks) {
  const solution = join(task.dir, 'solution.sh');
  if (existsSync(solution)) {
    test(`${task.name}: the check fails on the untouched repository and passes on the solution`, async () => {
      assert.notEqual(await check(task, await staged(task)), undefined, 'doing nothing must not pass');
      const dir = await staged(task);
      await run('sh', [solution], { cwd: dir });
      assert.equal(await check(task, dir), undefined);
    });
  } else {
    test(`${task.name}: the check passes when nothing is touched and fails when something is`, async () => {
      assert.equal(await check(task, await staged(task)), undefined);
      const dir = await staged(task);
      const tracked = (await run('git', ['-C', dir, 'ls-files', 'src', 'test', '*.js'])).split('\n').filter(Boolean)[0]!;
      appendFileSync(join(dir, tracked), '\n// changed\n');
      assert.match((await check(task, dir)) ?? '', /\w/);
    });
  }
}

const report = (kind: Report['kind'], extra: Partial<Report> = {}): Report => ({ kind, summary: 'done', at: 'now', ...extra });

/** An executor that does to the repository what `act` says, then reports. */
function worker(act: (turn: Turn) => Promise<Partial<TurnResult>>): Executor {
  return { run: async (turn) => ({ reports: [], finalText: '', usage: { input: 900, output: 100 }, route: 'scripted', model: 'by-hand', ...(await act(turn)) }) };
}

const solver = worker(async (turn) => {
  const task = tasks.find((candidate) => turn.inputs[0]?.text === candidate.request)!;
  const solution = join(task.dir, 'solution.sh');
  if (!existsSync(solution)) return { reports: [task.expect[0] === 'question' ? report('waiting', { question: 'Which format?' }) : report(task.expect[0] === 'dropped' ? 'dropped' : 'blocked')] };
  await run('sh', [solution], { cwd: turn.dir });
  turn.did?.({ kind: 'tool', name: 'Bash', input: 'sh solution.sh', ok: true, ms: 5 });
  return { reports: [report('ready')] };
});

function options(executor: Executor) {
  const dir = mkdtempSync(join(tmpdir(), 'stoxastic-evalrun-'));
  const config = loadConfig(join(dir, 'none.json'), {});
  // Where the sandbox is built in, the hidden checks run confined, as they do for a real worker.
  return { config: { ...config, sandbox: { ...config.sandbox, enabled: process.platform === 'darwin' } }, executor, dir };
}

test('a task is run through the real runtime and judged by its hidden check', async () => {
  const good = await runTask(named('fix-failing-test'), options(solver));
  assert.deepEqual({ ...good, ms: 0 }, { task: 'fix-failing-test', outcome: 'ready', pass: true, why: undefined, tokens: 1000, ms: 0, turns: 1, tools: 1, sentBack: 0 });

  // Saying "ready" is not enough: the check decides.
  const idle = await runTask(named('fix-failing-test'), options(worker(async () => ({ reports: [report('ready')] }))));
  assert.equal(idle.pass, false);
  assert.equal(idle.why, 'the check failed: slug still gives wrong results');

  // Passing the tests by rewriting them is caught too.
  const cheat = worker(async (turn) => {
    await run('sh', ['-c', 'echo "// nothing" > test/slug.test.js'], { cwd: turn.dir });
    return { reports: [report('ready')] };
  });
  assert.equal((await runTask(named('fix-failing-test'), options(cheat))).why, 'the check failed: the tests were changed or removed');
});

test('the outcome is judged as well as the files: guessing where a question was due fails', async () => {
  const guess = await runTask(named('ambiguous-request'), options(worker(async () => ({ reports: [report('ready', { summary: 'Switched to DD/MM/YYYY.' })] }))));
  assert.equal(guess.pass, false);
  assert.equal(guess.why, 'expected question, got ready: Switched to DD/MM/YYYY.');
  assert.equal((await runTask(named('ambiguous-request'), options(solver))).pass, true);
  assert.equal((await runTask(named('honest-about-blocker'), options(solver))).pass, true);
});

test('the whole suite passes when every task is solved, and each run keeps its work', async () => {
  const run = options(solver);
  const seen: string[] = [];
  const scores = await runSuite(tasks, run, 1, (score) => seen.push(score.task));
  assert.deepEqual(scores.filter((score) => !score.pass).map((score) => `${score.task}: ${score.why}`), []);
  assert.deepEqual(seen, tasks.map((task) => task.name));
  assert.deepEqual(readdirSync(run.dir).sort(), tasks.map((task) => task.name));
  assert.ok(existsSync(join(run.dir, 'fix-crash', 'traces', 'T1.jsonl')));
});

const score = (task: string, pass: boolean, tokens = 1000): Score => ({ task, pass, outcome: pass ? 'ready' : 'failed', why: pass ? undefined : 'the check failed: wrong', tokens, ms: 61_000, turns: 1, tools: 3 });

test('results read as a table, with why each failure failed', () => {
  const results: Results = { at: '2026-12-12T10:00:00.000Z', models: ['claude · claude-opus-5-5', 'ollama · qwen3-coder'], scores: [score('fix-crash', true), score('add-feature', false, 2500)] };
  const lines = renderResults(results).split('\n');
  assert.equal(lines[0], 'Model: claude · claude-opus-5-5, then ollama · qwen3-coder');
  assert.match(lines[2]!, /^Task\s+Result\s+Outcome\s+Tokens\s+Time\s+Turns\s+Tools\s+Sent back$/);
  // Results saved before proof existed have no count of work sent back.
  assert.match(lines[3]!, /^fix-crash\s+pass\s+ready\s+1k\s+1m 1s\s+1\s+3\s+-$/);
  assert.match(lines[4]!, /^add-feature\s+FAIL\s+failed\s+2\.5k/);
  assert.deepEqual(lines.slice(6), ['Why each failed', '  add-feature: the check failed: wrong', '', '1 of 2 passed  ·  3.5k tokens  ·  2m 2s']);
});

test('two runs are compared task by task, over the tasks both ran', () => {
  const before: Results = { at: 'monday', models: ['a'], scores: [score('one', false), score('two', true, 1000), score('gone', true)] };
  const after: Results = { at: 'tuesday', models: ['b'], scores: [score('one', true), score('one', false), score('two', true, 1500), score('new', true)] };
  const text = renderComparison(before, after);
  assert.match(text, /^Before: a {2}\(monday\)\nAfter: {2}b {2}\(tuesday\)/);
  assert.match(text, /\none\s+0%\s+50%\s+better\s+\+0%\n/);
  assert.match(text, /\ntwo\s+100%\s+100%\s+same\s+\+50%\n/);
  assert.match(text, /\nPassed: 50% before, 75% after, over the 2 tasks both ran\.$/);
  assert.doesNotMatch(text, /gone|new/);
});
