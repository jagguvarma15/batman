import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadChange } from '../src/change.ts';
import type { Config } from '../src/config.ts';
import type { Limits } from '../src/core/limits.ts';
import { tokens, type Report } from '../src/core/model.ts';
import { turnPrompt, type Consult, type Consulted, type Executor, type Turn, type TurnResult } from '../src/executor/executor.ts';
import { run } from '../src/process.ts';
import { changes, execIn, runChecks } from '../src/proof/checks.ts';
import { prove, type ProofJob } from '../src/proof/prover.ts';
import { blocking, reviewPrompt, type Verdict } from '../src/proof/review.ts';
import { scan } from '../src/proof/secrets.ts';
import { Runtime } from '../src/runtime.ts';
import { GitHubSource } from '../src/sources/github.ts';
import { LocalSource } from '../src/sources/local.ts';
import { renderTrace, Trace } from '../src/trace.ts';

const GIT = 'git -c user.name=t -c user.email=t@t';
/** A repository with one commit, as a ticket's directory starts. */
const REPO = `git init -q "$STOXASTIC_DIR" && cd "$STOXASTIC_DIR" && echo 'export const total = (a, b) => a + b;' > total.js && git add -A && ${GIT} commit -q -m start`;

async function repo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'stoxastic-proof-'));
  await run('sh', ['-c', REPO], { env: { ...process.env, STOXASTIC_DIR: dir } });
  return dir;
}

test('a secret is found in the lines a change adds, by place and kind, never by value', () => {
  const key = `AKIA${'A'.repeat(16)}`;
  const diff = [
    'diff --git a/src/config.js b/src/config.js',
    '--- a/src/config.js',
    '+++ b/src/config.js',
    '@@ -10,3 +10,4 @@ export const config = {',
    '   region: "us-east-1",',
    `-  old: "${key}",`,
    `+  key: "${key}",`,
    '+  name: "fine",',
    'diff --git a/deploy.pem b/deploy.pem',
    '--- /dev/null',
    '+++ b/deploy.pem',
    '@@ -0,0 +1,2 @@',
    '+-----BEGIN OPENSSH PRIVATE KEY-----',
    '+b3BlbnNzaC1rZXktdjEAAAAA',
  ].join('\n');
  const leaks = scan(diff, ['stoxastic-router-key-123']);
  assert.deepEqual(leaks, [
    { file: 'src/config.js', line: 11, what: 'an AWS access key' },
    { file: 'deploy.pem', line: 1, what: 'a private key' },
  ]);
  assert.ok(!JSON.stringify(leaks).includes(key));
  // One of stoXastic's own keys is a leak whatever it looks like. A removed line is not.
  assert.deepEqual(scan('+++ b/a.txt\n@@ -1 +1,2 @@\n context\n+token = stoxastic-router-key-123\n', ['stoxastic-router-key-123']), [{ file: 'a.txt', line: 2, what: "one of stoXastic's own keys" }]);
  assert.deepEqual(scan(`+++ b/a.txt\n@@ -1,2 +1 @@\n-ghp_${'a'.repeat(36)}\n kept\n`), []);
  assert.deepEqual(scan('+++ b/a.txt\n@@ -0,0 +1 @@\n+const sk = "short";\n', ['', 'abc']), [], 'a short or empty value is not searched for');
});

test('every check is run, and a failing one comes back with the end of what it printed', async () => {
  const dir = await repo();
  const results = await runChecks(['test -f total.js', 'echo to-stdout; echo to-stderr >&2; exit 2', 'echo still-run'], execIn(dir, undefined), 1);
  assert.deepEqual(results.map((check) => check.ok), [true, false, true]);
  assert.equal(results[1]!.output, 'to-stdout\nto-stderr');
  assert.equal(results[0]!.output, '');
  const slow = await runChecks(['sleep 5'], execIn(dir, undefined), 0.005);
  assert.equal(slow[0]!.ok, false);
  assert.match(slow[0]!.output, /It did not finish within 0\.005 minutes\./);
});

test('the change is everything that differs from where the work started: commits, edits and new files', async () => {
  const dir = await repo();
  const exec = execIn(dir, undefined);
  const base = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
  assert.equal(await changes(exec, base), undefined, 'nothing has changed yet');
  writeFileSync(join(dir, 'committed.js'), 'export const committed = 1;\n');
  await run('sh', ['-c', `git add -A && ${GIT} commit -q -m more`], { cwd: dir });
  writeFileSync(join(dir, 'total.js'), 'export const total = (a, b) => a - b;\n');
  writeFileSync(join(dir, 'brand new.js'), 'export const fresh = 1;\n');
  const diff = (await changes(exec, base))!;
  assert.match(diff, /\+export const committed = 1;/);
  assert.match(diff, /\+export const total = \(a, b\) => a - b;/);
  assert.match(diff, /\+\+\+ b\/brand new\.js\t\n@@ -0,0 \+1 @@\n\+export const fresh = 1;/);
  assert.deepEqual(scan(`+++ b/brand new.js\t\n@@ -0,0 +1 @@\n+AKIA${'B'.repeat(16)}\n`), [{ file: 'brand new.js', line: 1, what: 'an AWS access key' }]);
  // The worker's index is left as it was.
  assert.match(await run('git', ['-C', dir, 'status', '--short']), /^\?\? "brand new\.js"$/m);
  assert.equal(await changes(execIn(mkdtempSync(join(tmpdir(), 'stoxastic-plain-')), undefined)), undefined, 'a directory that is not a repository has no change to show');

  // Newer commits merged in from the branch the work goes to are not the worker's change.
  await run('sh', ['-c', `git add -A && ${GIT} commit -q -m work && git checkout -q -b upstream ${base} && echo 'export const theirs = 1;' > theirs.js && git add -A && ${GIT} commit -q -m theirs && git update-ref refs/remotes/origin/main HEAD && git checkout -q - && ${GIT} merge -q --no-edit upstream`], { cwd: dir });
  assert.match((await changes(exec, base))!, /theirs/, 'from where the work started, their commit shows');
  const mine = (await changes(exec, base, 'origin/main'))!;
  assert.doesNotMatch(mine, /theirs/);
  assert.match(mine, /\+export const committed = 1;/);
  assert.match((await changes(exec, base, 'origin/gone'))!, /theirs/, 'without that branch, it falls back to where the work started');
  assert.match((await changes(exec, base, 'x; touch owned'))!, /theirs/);
  assert.equal(existsSync(join(dir, 'owned')), false, 'a branch name is never run as a command');
});

test('only a must-fix sends work back, and a failing verdict that names none is its own finding', () => {
  const should: Verdict = { pass: true, summary: 'Fine.', findings: [{ severity: 'should-fix', what: 'Name the constant.' }, { severity: 'note', what: 'Uses a loop.' }] };
  assert.deepEqual(blocking(should), []);
  const must: Verdict = { pass: true, summary: 'Mostly fine.', findings: [{ severity: 'must-fix', where: 'total.js:1', what: 'Subtracts.' }] };
  assert.deepEqual(blocking(must).map((found) => found.what), ['Subtracts.'], 'a must-fix blocks even when the verdict says pass');
  assert.deepEqual(blocking({ pass: false, summary: 'Does not do what was asked.', findings: [] }), [{ severity: 'must-fix', what: 'Does not do what was asked.' }]);

  const prompt = reviewPrompt('Fix the total.', 'Fixed it.', '+x'.repeat(40_000), [{ command: 'npm test', ok: true, ms: 1, output: '' }]);
  assert.match(prompt, /<request>\nFix the total\.\n<\/request>/);
  assert.match(prompt, /- `npm test`: passed/);
  assert.match(prompt, /The diff is 80000 characters long and is cut here\./);
  assert.match(reviewPrompt('r', 's', 'd', []), /No check commands are configured, so nothing was run\./);
});

/** An executor whose turns and reviews are scripted. */
class Scripted implements Executor {
  prompts: string[] = [];
  reviews: Consult[] = [];
  private script: Array<(turn: Turn) => Promise<Partial<TurnResult>> | Partial<TurnResult>>;
  verdicts: Array<Consulted | Verdict> = [];
  constructor(...script: Array<(turn: Turn) => Promise<Partial<TurnResult>> | Partial<TurnResult>>) {
    this.script = script;
  }
  async run(turn: Turn): Promise<TurnResult> {
    this.prompts.push(turnPrompt(turn));
    const step = this.script.shift();
    if (!step) throw new Error('unexpected turn');
    return { reports: [], finalText: '', ...(await step(turn)) };
  }
  async consult(job: Consult): Promise<Consulted> {
    this.reviews.push(job);
    const next = this.verdicts.shift();
    if (!next) throw new Error('unexpected review');
    job.did?.({ kind: 'tool', name: 'Read', input: 'total.js', ok: true, ms: 2 });
    return 'findings' in next ? { answer: next, usage: { input: 700, output: 50 }, route: 'scripted', model: 'reviewer' } : next;
  }
}

const pass: Verdict = { pass: true, summary: 'Does what was asked.', findings: [] };
const settings = { checks: [], review: true, checkMinutes: 1 };

async function job(dir: string, extra: Partial<ProofJob> = {}): Promise<ProofJob> {
  const base = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
  return { dir, exec: execIn(dir, undefined), base, request: 'Make total subtract.', said: 'Done.', known: [], signal: new AbortController().signal, ...extra };
}

test('proof joins the three: no secret, the checks pass, and a review finds nothing that must be fixed', async () => {
  const dir = await repo();
  const executor = new Scripted();
  assert.equal(await prove(settings, executor, await job(dir)), undefined, 'nothing changed and nothing to run: nothing to prove');

  writeFileSync(join(dir, 'total.js'), 'export const total = (a, b) => a - b;\n');
  executor.verdicts.push({ ...pass, findings: [{ severity: 'should-fix', where: 'total.js:1', what: 'Rename it to difference.' }] });
  const proof = (await prove({ ...settings, checks: ['node -e "import(\'./total.js\').then(m => process.exit(m.total(3, 1) === 2 ? 0 : 1))"'] }, executor, await job(dir)))!;
  assert.equal(proof.pass, true);
  assert.deepEqual(proof.findings, []);
  assert.match(proof.checked[0]!, /^`node -e .*` passed\.$/);
  assert.equal(proof.checked[1], 'A second session reviewed the change and found nothing that must be fixed. It suggests: total.js:1: Rename it to difference.');
  assert.deepEqual(proof.usage, { input: 700, output: 50 });
  // The reviewer is handed the request, the author's claim, the change and the check results.
  assert.match(executor.reviews[0]!.prompt, /Make total subtract\.[\s\S]*Done\.[\s\S]*passed[\s\S]*\+export const total = \(a, b\) => a - b;/);
  assert.equal(executor.reviews[0]!.answer.name, 'verdict');
  // The very change that passed is not proven again.
  assert.equal(await prove({ ...settings, checks: ['true'] }, executor, await job(dir, { proven: proof.digest })), undefined);
});

test('a failing check, a secret or a must-fix each fail the proof, and say what to fix', async () => {
  const dir = await repo();
  writeFileSync(join(dir, 'total.js'), 'export const total = (a, b) => a * b;\n');

  const executor = new Scripted();
  const failing = (await prove({ ...settings, checks: ['echo "expected 2, got 3"; exit 1'] }, executor, await job(dir)))!;
  assert.equal(failing.pass, false);
  assert.deepEqual(failing.findings, ['The check `echo "expected 2, got 3"; exit 1` failed when stoXastic ran it:\nexpected 2, got 3']);
  assert.deepEqual(failing.failed, ['check: echo "expected 2, got 3"; exit 1']);
  assert.equal(executor.reviews.length, 0, 'work that fails its checks is not reviewed');

  executor.verdicts.push({ pass: false, summary: 'Wrong.', findings: [{ severity: 'must-fix', where: 'total.js:1', what: 'It multiplies; the request was to subtract.' }] });
  const rejected = (await prove(settings, executor, await job(dir)))!;
  assert.equal(rejected.pass, false);
  assert.deepEqual(rejected.findings, ['The reviewer found: total.js:1: It multiplies; the request was to subtract.']);
  assert.deepEqual(rejected.failed, ['review: 1 must-fix finding']);

  writeFileSync(join(dir, 'settings.js'), `export const key = "sk-ant-${'x'.repeat(40)}";\n`);
  const leaked = (await prove(settings, executor, await job(dir)))!;
  assert.equal(leaked.pass, false);
  assert.deepEqual(leaked.findings, ['settings.js:1 holds an Anthropic key. Remove it from the change, and from the commits if it was committed.']);
  assert.equal(executor.reviews.length, 1, 'a change with a secret in it is not sent to a reviewer');
});

test('a review that cannot be had is tried once more, then said plainly, and does not fail the work', async () => {
  const dir = await repo();
  writeFileSync(join(dir, 'total.js'), 'export const total = (a, b) => a - b;\n');
  const executor = new Scripted();
  executor.verdicts.push({ error: 'the session ended with error_max_turns', usage: { input: 100, output: 1 } }, { answer: { pass: 'yes' }, usage: { input: 200, output: 2 } });
  const proof = (await prove(settings, executor, await job(dir)))!;
  assert.equal(proof.pass, true);
  assert.deepEqual(proof.checked, ['The change was not reviewed: the reviewing session gave a verdict that could not be read.']);
  assert.deepEqual(proof.usage, { input: 300, output: 3 }, 'both tries are counted');
  assert.equal(executor.reviews.length, 2);

  const cannot = (await prove(settings, { run: async () => ({ reports: [], finalText: '' }) }, await job(dir)))!;
  assert.deepEqual(cannot.checked, ['The change was not reviewed: this executor cannot run a reviewing session.']);
  assert.equal((await prove({ ...settings, review: false }, executor, await job(dir)))!.checked.length, 0);
});

function setup(proof: Partial<Config['proof']> = {}, limits: Partial<Limits> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'stoxastic-'));
  const config: Config = {
    stateDir,
    concurrency: 2,
    pollSeconds: 1,
    limits: { turnMinutes: null, ticketTokens: null, dailyTokens: null, ...limits },
    home: stateDir,
    sandbox: { enabled: false, network: [], deny: [], write: [] },
    knowledge: { auto: true },
    proof: { checks: [], review: true, rounds: 3, checkMinutes: 1, ...proof },
    models: { use: ['claude'], settings: {}, cooldownSeconds: 300, roles: {} },
    executor: { allowedTools: [], disallowedTools: [], prepare: REPO },
    sources: { local: { allow: ['alice'] } },
  };
  const local = new LocalSource(stateDir);
  const replies = () =>
    existsSync(join(stateDir, 'replies.jsonl'))
      ? readFileSync(join(stateDir, 'replies.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).text as string)
      : [];
  return { stateDir, config, local, replies };
}

const report = (kind: Report['kind'], extra: Partial<Report> = {}): Report => ({ kind, summary: 'done', at: 'now', ...extra });
const CHECK = 'node -e "import(\'./total.js\').then(m => { if (m.total(3, 1) !== 2) { console.log(\'total(3, 1) should be 2\'); process.exit(1); } })"';
const writes = (body: string, summary: string) => (turn: Turn) => {
  writeFileSync(join(turn.dir, 'total.js'), `export const total = (a, b) => ${body};\n`);
  return { sessionId: 's1', route: 'scripted', model: 'worker', usage: { input: 1000, output: 100 }, reports: [report('ready', { summary })] };
};

test('work called ready is sent back until it passes, and a person hears only of the result', async () => {
  const { stateDir, config, local, replies } = setup({ checks: [CHECK] });
  const executor = new Scripted(writes('a * b', 'Made it subtract.'), writes('a - b', 'Now it subtracts.'));
  executor.verdicts.push({ ...pass });
  local.ask('Make total subtract.', 'alice');
  const promoted: string[] = [];
  const source = Object.assign(local, { promote: async (branch: string) => (promoted.push(branch), true) });
  const runtime = new Runtime({ config, sources: [source], executor });
  await runtime.once();

  // The first claim reached nobody. The worker got what stoXastic found, in the same session.
  assert.deepEqual(replies(), [
    'On it. Tracking this as T1.',
    `T1 is ready: Now it subtracts.\nChecked: \`${CHECK}\` passed. A second session reviewed the change and found nothing that must be fixed.`,
  ]);
  assert.match(executor.prompts[1]!, /<message kind="Checks on your work" from="stoxastic"[^>]*>\nYou reported this work ready\. Before anyone was told, it was checked, and it did not pass:\n\nThe check `node -e .*` failed when stoXastic ran it:\ntotal\(3, 1\) should be 2\n\nFix what is listed, then report ready again\./);
  assert.equal(executor.reviews.length, 1, 'only work that passes its checks is reviewed');

  const ticket = runtime.state.tickets.T1!;
  assert.equal(ticket.state, 'ended');
  assert.equal(ticket.proofRounds, undefined);
  assert.deepEqual(ticket.reports.map((item) => item.kind), ['progress', 'ready']);
  // The review's tokens are the ticket's.
  assert.equal(tokens(ticket.usage), 1100 + 1100 + 750);
  // A pull request is taken out of draft once, when the work is proven.
  assert.deepEqual(promoted, [ticket.branch]);

  const trace = new Trace(stateDir).read('T1');
  assert.deepEqual(trace.filter((event) => event.kind === 'proof').map((event) => event.kind === 'proof' && [event.pass, event.round, event.failed]), [[false, 1, [`check: ${CHECK}`]], [true, 2, []]]);
  assert.deepEqual(trace.filter((event) => event.kind === 'end').map((event) => event.kind === 'end' && event.outcome), ['unproven', 'ready']);
  assert.ok(trace.some((event) => event.kind === 'tool' && event.name === 'review:Read'));
  // The detail behind each proof is kept: how the checks went, and what the reviewer said.
  const proofs = trace.filter((event) => event.kind === 'proof');
  assert.deepEqual(proofs.map((event) => event.checks?.map((check) => check.ok)), [[false], [true]]);
  assert.match(proofs[0]!.checks![0]!.output, /should be 2/);
  assert.deepEqual([proofs[0]!.verdict, proofs[1]!.verdict?.summary], [undefined, 'Does what was asked.']);
  assert.equal(trace.filter((event) => event.kind === 'proving').length, 2);
  assert.match(loadChange(stateDir, 'T1')!, /\+export const total = \(a, b\) => a - b;/, 'the change is kept as the last turn left it');
  const shown = renderTrace(ticket, trace);
  assert.match(shown, /Proof failed \(round 1\): check: node -e/);
  assert.match(shown, /Proof passed {2}\(\d+ms, 700 in, 50 out\)/);
});

test('work that keeps failing its proof is reported blocked, with what still fails', async () => {
  const { config, local, replies } = setup({ review: false, rounds: 2, checks: [CHECK] });
  const executor = new Scripted(writes('a * b', 'Done.'), writes('a + b + 0', 'Done again.'), writes('a - b', 'Really done.'));
  const thread = local.ask('Make total subtract.', 'alice');
  const promoted: string[] = [];
  const runtime = new Runtime({ config, sources: [Object.assign(local, { promote: async (branch: string) => (promoted.push(branch), true) })], executor });
  await runtime.once();

  assert.deepEqual(replies().slice(1), [`T1 is blocked: the work did not pass its checks after 2 tries. Still failing:\nThe check \`${CHECK}\` failed when stoXastic ran it:\ntotal(3, 1) should be 2`]);
  assert.deepEqual(promoted, [], 'unproven work stays a draft');
  assert.equal(runtime.state.tickets.T1!.state, 'open');

  // A person's reply starts a fresh count.
  local.ask('Try once more.', 'alice', thread);
  await runtime.once();
  assert.match(replies().at(-1)!, /^T1 is ready: Really done\.\nChecked: /);
  assert.deepEqual(promoted.length, 1);
});

test('a must-fix from the reviewer sends the work back, and a secret never reaches a person as ready', async () => {
  const { config, local, replies } = setup({ rounds: 2 });
  const executor = new Scripted(
    writes('a * b', 'Done.'),
    (turn) => {
      writeFileSync(join(turn.dir, 'key.txt'), `ghp_${'k'.repeat(36)}\n`);
      return writes('a - b', 'Done, with a key.')(turn);
    },
  );
  executor.verdicts.push({ pass: false, summary: 'Wrong.', findings: [{ severity: 'must-fix', where: 'total.js:1', what: 'It multiplies.' }] });
  local.ask('Make total subtract.', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();
  assert.match(executor.prompts[1]!, /The reviewer found: total\.js:1: It multiplies\./);
  assert.deepEqual(replies().slice(1), ['T1 is blocked: the work did not pass its checks after 2 tries. Still failing:\nkey.txt:1 holds a GitHub token. Remove it from the change, and from the commits if it was committed.']);
});

test('ready with nothing changed needs no proof, and a draft that cannot be marked ready is said', async () => {
  const { config, local, replies } = setup();
  const executor = new Scripted(() => ({ reports: [report('ready', { summary: 'It already subtracts nothing; no change needed.', url: 'https://example.test/pr/1' })] }));
  local.ask('Check the total.', 'alice');
  const source = Object.assign(local, { promote: async () => Promise.reject(new Error('HTTP 502')) });
  await new Runtime({ config, sources: [source], executor }).once();
  assert.deepEqual(replies().slice(1), ['T1 is ready: It already subtracts nothing; no change needed.\nIts pull request is still a draft: stoXastic could not mark it ready (HTTP 502).\nhttps://example.test/pr/1']);
  assert.equal(executor.reviews.length, 0);
});

test('a directory that only sits inside another repository is not the ticket\'s: no branch is named, and that repository\'s edits are not its change', async () => {
  // As when stoXastic is tried from inside a clone: its state, and so each ticket's directory, lies within somebody's repository.
  const outer = await repo();
  writeFileSync(join(outer, 'total.js'), 'export const total = (a, b) => a * b;\n');
  const { config } = setup();
  config.stateDir = join(outer, 'state');
  delete config.executor.prepare;
  const local = new LocalSource(config.stateDir);
  let dir = '';
  const executor = new Scripted((turn) => {
    dir = turn.dir;
    writeFileSync(join(dir, 'hello.txt'), 'stoxastic\n');
    return { reports: [report('ready', { summary: 'Created hello.txt.' })] };
  });
  local.ask('create a file named hello.txt', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();

  assert.match(executor.prompts[0]!, /Your working directory is not a git repository, and this ticket has no branch and no pull request\./);
  assert.doesNotMatch(executor.prompts[0]!, /Your branch/);
  assert.equal(runtime.state.tickets.T1?.base, undefined, 'the commit of the repository above is not where this work started');
  assert.equal(await changes(execIn(dir, undefined)), undefined, 'what differs in the repository above is not the worker\'s change');
  assert.equal(executor.reviews.length, 0);
  const said = readFileSync(join(config.stateDir, 'replies.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).text as string);
  assert.equal(said.at(-1), 'T1 is ready: Created hello.txt.');
});

test('the trace holds what a worker said and did, and none of the keys stoXastic holds', async () => {
  const { stateDir, config, local } = setup();
  const key = 'sk-very-secret-value';
  const executor = new Scripted((turn) => {
    turn.spent?.({ input: 900, output: 100 });
    turn.did?.({ kind: 'say', text: `The key is ${key}.` });
    turn.did?.({ kind: 'call', id: 'a', name: 'Bash', input: `cat ${turn.dir}/a.txt ${key}` });
    turn.did?.({ kind: 'tool', id: 'a', name: 'Bash', input: `cat ${turn.dir}/a.txt ${key}`, ok: true, ms: 1 });
    return { reports: [report('waiting')] };
  });
  local.ask('Look around.', 'alice');
  // An empty or short value would blank out half the trace.
  await new Runtime({ config, sources: [local], executor, known: [key, '', 'a'] }).once();
  const trace = new Trace(stateDir).read('T1').slice(1, 4).map(({ at: _, ...event }) => event);
  assert.deepEqual(trace, [
    { kind: 'say', text: 'The key is [key].' },
    { kind: 'call', id: 'a', name: 'Bash', input: 'cat a.txt [key]' },
    { kind: 'tool', id: 'a', name: 'Bash', input: 'cat a.txt [key]', ok: true, ms: 1, spent: 1000 },
  ]);
  assert.equal(loadChange(stateDir, 'T1'), undefined, 'nothing changed, so there is no change to read');

  // Nor does one come in by way of a check's output, or the change itself.
  const leaky = setup({ checks: [`echo ${key}; false`] });
  leaky.local.ask('Make total subtract.', 'alice');
  await new Runtime({ config: leaky.config, sources: [leaky.local], executor: new Scripted(writes(`a - b; // ${key}`, 'Done.')), known: [key] }).once();
  const proof = new Trace(leaky.stateDir).read('T1').find((event) => event.kind === 'proof');
  assert.match(JSON.stringify(proof), /\[key\]/);
  assert.doesNotMatch(JSON.stringify(new Trace(leaky.stateDir).read('T1')), new RegExp(key));
  assert.match(loadChange(leaky.stateDir, 'T1')!, /\/\/ \[key\]/);
});

test('a limit reached while the work is being checked pauses it, and nobody is told it is ready', async () => {
  const { config, local, replies } = setup({}, { ticketTokens: 1500 });
  const executor = new Scripted(writes('a - b', 'Done.'), writes('a - b', 'Done.'));
  // The review pushes the ticket over its limit before it answers.
  executor.consult = async (job) => {
    job.spent?.({ input: 600, output: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return job.signal.aborted ? { error: 'aborted', usage: { input: 600, output: 0 } } : { answer: pass };
  };
  local.ask('Make total subtract.', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();
  assert.deepEqual(replies().slice(1), ['T1 is paused: this work has used 1.7k tokens, and its limit is 1.5k. Reply here to let it continue.']);
  assert.ok(runtime.state.tickets.T1!.held);
  assert.deepEqual(runtime.state.tickets.T1!.reports.map((item) => item.kind), []);
});

test('the GitHub source takes a pull request out of draft by its branch', async () => {
  const calls: string[][] = [];
  const github = new GitHubSource({ repo: 'acme/app', mention: '@stoxastic' }, 30, async (args) => {
    calls.push(args);
    if (args.includes('stoxastic/none')) throw new Error('gh pr failed: no pull requests found for branch "stoxastic/none"');
    if (args.includes('stoxastic/down')) throw new Error('gh pr failed: HTTP 502');
    return '';
  });
  assert.equal(await github.promote('stoxastic/t1-fix'), true);
  assert.deepEqual(calls[0], ['pr', 'ready', 'stoxastic/t1-fix', '--repo', 'acme/app']);
  assert.equal(await github.promote('stoxastic/none'), false);
  await assert.rejects(github.promote('stoxastic/down'), /HTTP 502/);
});
