import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderStatus } from '../src/cli.ts';
import type { Config } from '../src/config.ts';
import type { Limits } from '../src/core/limits.ts';
import type { Report } from '../src/core/model.ts';
import { turnPrompt, type Executor, type Turn, type TurnResult } from '../src/executor/executor.ts';
import { requestStop, Runtime, statePath } from '../src/runtime.ts';
import { GitHubSource, MARKER, pullRequestTriggers, toTrigger, type GitHubItem, type PullRequestView } from '../src/sources/github.ts';
import { run } from '../src/process.ts';
import { LocalSource } from '../src/sources/local.ts';
import { loadState } from '../src/store.ts';
import { Trace } from '../src/trace.ts';

function setup(prepare?: string, limits: Partial<Limits> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'stoxastic-'));
  const config: Config = {
    stateDir,
    concurrency: 2,
    pollSeconds: 1,
    limits: { turnMinutes: null, ticketTokens: null, dailyTokens: null, ...limits },
    home: stateDir,
    sandbox: { enabled: false, network: [], deny: [], write: [] },
    knowledge: { auto: true },
    proof: { checks: [], review: true, rounds: 3, checkMinutes: 15 },
    models: { use: ['claude'], settings: {}, cooldownSeconds: 300, roles: {} },
    executor: { allowedTools: [], disallowedTools: [], prepare },
    sources: { local: { allow: ['alice'] } },
  };
  const local = new LocalSource(stateDir);
  const replies = () =>
    existsSync(join(stateDir, 'replies.jsonl'))
      ? readFileSync(join(stateDir, 'replies.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).text as string)
      : [];
  return { stateDir, config, local, replies };
}

/** An executor that replays scripted turns and records what it was given. */
class Scripted implements Executor {
  turns: Turn[] = [];
  prompts: string[] = [];
  private script: Array<(turn: Turn) => Promise<Partial<TurnResult>> | Partial<TurnResult>>;
  constructor(...script: Array<(turn: Turn) => Promise<Partial<TurnResult>> | Partial<TurnResult>>) {
    this.script = script;
  }
  async run(turn: Turn): Promise<TurnResult> {
    this.turns.push(turn);
    this.prompts.push(turnPrompt(turn));
    const step = this.script.shift();
    if (!step) throw new Error('unexpected turn');
    return { reports: [], finalText: '', ...(await step(turn)) };
  }
}

const report = (kind: Report['kind'], extra: Partial<Report> = {}): Report => ({ kind, summary: 'done', at: 'now', ...extra });

test('a request runs to a result, and a later message resumes the same session', async () => {
  const { stateDir, config, local, replies } = setup('mkdir "$STOXASTIC_DIR" && echo "$STOXASTIC_TICKET" > "$STOXASTIC_DIR/prepared"');
  const executor = new Scripted(
    (turn) => {
      turn.did?.({ kind: 'tool', name: 'Bash', input: 'npm test', ok: true, ms: 3 });
      return { sessionId: 's1', route: 'scripted', usage: { input: 10, output: 2 }, reports: [report('progress'), report('ready', { summary: 'Added the page.' })] };
    },
    () => ({ sessionId: 's1', reports: [report('dropped')] }),
  );
  const thread = local.ask('add a status page', 'alice');
  local.ask('add a status page', 'mallory');
  await new Runtime({ config, sources: [local], executor }).once();

  assert.equal(executor.turns.length, 1, 'only the allowed sender started work');
  const traced = new Trace(stateDir).read('T1');
  assert.deepEqual(traced.map((event) => event.kind), ['start', 'tool', 'proving', 'end']);
  assert.deepEqual({ ...traced[3], at: '', ms: 0 }, { at: '', kind: 'end', outcome: 'ready', ms: 0, route: 'scripted', usage: { input: 10, output: 2 } });
  assert.equal(readFileSync(join(executor.turns[0]!.dir, 'prepared'), 'utf8').trim(), 'T1');
  assert.match(executor.prompts[0]!, /Ticket T1: add a status page/);
  assert.deepEqual(replies(), ['On it. Tracking this as T1.', 'T1 is ready: Added the page.']);

  // A new process: state comes back from disk.
  local.ask('thanks!', 'alice', thread);
  await new Runtime({ config, sources: [local], executor }).once();
  assert.equal(executor.turns.length, 2);
  assert.equal(executor.turns[1]!.ticket.sessionId, 's1');
  assert.deepEqual(executor.turns[1]!.inputs.map((input) => input.text), ['thanks!'], 'a resumed session gets only what is new');
  assert.equal(replies().length, 2, 'nothing to do means nothing said');
  assert.equal(loadState(statePath(stateDir)).tickets.T1!.end?.reason, 'dropped');
});

test('a turn that fails or ends without a report is reported as a failure, then retried with the full history', async () => {
  const { config, local, replies, stateDir } = setup();
  const executor = new Scripted(
    () => {
      throw new Error('no credentials');
    },
    () => ({ sessionId: 's1', finalText: 'I think I am done.' }),
  );
  const thread = local.ask('fix the build', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();
  assert.equal(replies().at(-1), 'T1 failed: no credentials');
  assert.match(renderStatus(loadState(statePath(stateDir))), /Needs you\n {2}T1 {2}fix the build\n {6}Failed: no credentials/);

  local.ask('credentials are fixed, try again', 'alice', thread);
  await runtime.once();
  assert.deepEqual(executor.turns[1]!.inputs.map((input) => input.kind), ['request', 'followup']);
  assert.match(replies().at(-1)!, /^T1 failed: the worker ended its turn without reporting\. Its last words: I think I am done\./);
});

test('a failed prepare command fails the ticket without starting a session', async () => {
  const { config, local, replies } = setup('echo "no such repository" >&2; exit 3');
  const executor = new Scripted();
  local.ask('fix the build', 'alice');
  await new Runtime({ config, sources: [local], executor }).once();
  assert.equal(executor.turns.length, 0);
  assert.equal(replies().at(-1), 'T1 failed: the prepare command failed: no such repository');
});

test('a stop command interrupts a running turn and discards its report', async () => {
  const { config, local, replies, stateDir } = setup();
  let aborted = false;
  const executor = new Scripted(async (turn) => {
    requestStop(stateDir, 'T1');
    await runtime.tick(true);
    aborted = turn.signal.aborted;
    return { reports: [report('ready')] };
  });
  local.ask('long job', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();
  assert.equal(aborted, true);
  assert.deepEqual(replies(), ['On it. Tracking this as T1.', 'Stopped T1.']);
  assert.equal(runtime.state.tickets.T1!.end?.reason, 'stopped');
  assert.equal(runtime.state.tickets.T1!.running, false);
});

test('no more turns run at once than the concurrency limit', async () => {
  const { config, local } = setup();
  let running = 0;
  let peak = 0;
  const turn = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
    return { reports: [report('ready')] };
  };
  const executor = new Scripted(turn, turn, turn, turn, turn);
  for (let i = 0; i < 5; i += 1) local.ask(`job ${i}`, 'alice');
  await new Runtime({ config, sources: [local], executor }).once();
  assert.equal(executor.turns.length, 5);
  assert.equal(peak, 2);
});

const options = { repo: 'acme/app', mention: '@stoxastic' };
const comment = (over: Partial<GitHubItem> = {}): GitHubItem => ({
  id: 7,
  body: 'Hey @stoxastic, fix this please',
  user: { login: 'alice', type: 'User' },
  created_at: '2026-01-02T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  html_url: 'https://github.test/acme/app/issues/12#issuecomment-7',
  issue_url: 'https://api.github.test/repos/acme/app/issues/12',
  ...over,
});

test('a turn that runs past its time limit is stopped, and its ticket waits for a person', async () => {
  const { config, local, replies, stateDir } = setup(undefined, { turnMinutes: 0.0005 });
  const executor = new Scripted(
    async (turn) => {
      await new Promise((resolve) => turn.signal.addEventListener('abort', resolve, { once: true }));
      return { sessionId: 's1', error: 'aborted', usage: { input: 400, output: 20 } };
    },
    () => ({ sessionId: 's1', reports: [report('ready')] }),
  );
  const thread = local.ask('long job', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();
  assert.deepEqual(replies(), ['On it. Tracking this as T1.', 'T1 is paused: a turn ran for 0.0005 minutes, the limit for one turn. Reply here to let it continue.']);
  assert.match(renderStatus(runtime.state), /Needs you\n {2}T1 {2}long job\n {6}Paused: a turn ran for 0\.0005 minutes, the limit for one turn\. Reply on its thread to let it continue\./);
  assert.deepEqual(runtime.state.tickets.T1!.usage, { input: 400, output: 20 }, 'a stopped turn is still counted');
  assert.deepEqual(new Trace(stateDir).read('T1').map((event) => event.kind), ['start', 'stop', 'end'], 'the trace says a limit stopped it');

  await runtime.once();
  assert.equal(executor.turns.length, 1, 'nothing runs on paused work');

  local.ask('keep going', 'alice', thread);
  await runtime.once();
  assert.deepEqual(executor.turns[1]!.inputs.map((input) => input.kind), ['recovery', 'followup']);
  assert.equal(replies().at(-1), 'T1 is ready: done');
});

test('a ticket that uses up its tokens is stopped midway and paused; a reply lets it use as many again', async () => {
  const { config, local, replies } = setup(undefined, { ticketTokens: 1000 });
  const stopped: boolean[] = [];
  const executor = new Scripted(
    (turn) => {
      turn.spent?.({ input: 500, output: 10 });
      stopped.push(turn.signal.aborted);
      turn.spent?.({ input: 1100, output: 100 });
      stopped.push(turn.signal.aborted);
      return { sessionId: 's1', usage: { input: 1100, output: 100 } };
    },
    (turn) => {
      turn.spent?.({ input: 600, output: 0 });
      stopped.push(turn.signal.aborted);
      return { sessionId: 's1', usage: { input: 600, output: 0 }, reports: [report('waiting', { question: 'Which one?' })] };
    },
    // Under the limit while it ran, over it once the turn's final count is in.
    () => ({ sessionId: 's1', usage: { input: 500, output: 0 }, reports: [report('waiting', { question: 'And then?' })] }),
  );
  const thread = local.ask('big job', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor });
  await runtime.once();
  assert.deepEqual(stopped, [false, true]);
  assert.equal(replies().at(-1), 'T1 is paused: this work has used 1.2k tokens, and its limit is 1k. Reply here to let it continue.');

  local.ask('go on', 'alice', thread);
  await runtime.once();
  assert.deepEqual(stopped, [false, true, false], 'the go-ahead counts its tokens afresh');
  assert.equal(replies().at(-1), 'T1 needs an answer: Which one?');

  local.ask('the first', 'alice', thread);
  await runtime.once();
  assert.deepEqual(replies().slice(-2), ['T1 needs an answer: And then?', 'T1 is paused: this work has used 1.1k tokens, and its limit is 1k. Reply here to let it continue.']);
  assert.deepEqual(runtime.state.tickets.T1!.usage, { input: 2200, output: 100 });
});

test("when the day's tokens are used up, work stops with no ticket blamed and goes on the next day", async () => {
  const { config, local, replies } = setup(undefined, { dailyTokens: 1000 });
  config.concurrency = 1;
  let now = new Date(2026, 0, 1, 23, 0);
  const lines: string[] = [];
  const executor = new Scripted(
    (turn) => {
      turn.spent?.({ input: 1200, output: 0 });
      return { sessionId: 's1', error: turn.signal.aborted ? 'aborted' : undefined, usage: { input: 1200, output: 0 } };
    },
    () => ({ sessionId: 's1', reports: [report('ready')] }),
    () => ({ reports: [report('ready')] }),
  );
  local.ask('job one', 'alice');
  local.ask('job two', 'alice');
  const runtime = new Runtime({ config, sources: [local], executor, log: (line) => lines.push(line), now: () => now });
  await runtime.once();
  await runtime.tick(true);
  assert.equal(executor.turns.length, 1, 'the second ticket does not start');
  assert.deepEqual(replies(), ['On it. Tracking this as T1.', 'On it. Tracking this as T2.'], 'nobody is asked to act');
  assert.deepEqual(lines.filter((line) => line.includes('tomorrow')), ['all work today has used 1.2k tokens, and the limit for one day is 1k; no turn starts until tomorrow']);
  assert.match(renderStatus(runtime.state, config.limits, now), /\nToday: 1\.2k of 1k tokens used\. Nothing more runs until tomorrow\.$/);

  now = new Date(2026, 0, 2, 0, 5);
  await runtime.once();
  assert.equal(executor.turns.length, 3);
  assert.deepEqual(executor.turns[1]!.inputs.map((input) => input.kind), ['recovery'], 'the stopped turn picks up where it was');
  assert.deepEqual(replies().slice(-2), ['T1 is ready: done', 'T2 is ready: done']);
  assert.match(renderStatus(runtime.state, config.limits, now), /\nToday: 0 of 1k tokens used\.$/);
});

test('GitHub items become triggers; own, old and bot messages are handled before the domain', () => {
  const since = '2026-01-01T00:00:00.000Z';
  const trigger = toTrigger(comment(), options, since)!;
  assert.deepEqual(
    { id: trigger.id, thread: trigger.thread, actor: trigger.actor, addressed: trigger.addressed },
    { id: 'github:comment:7', thread: 'acme/app#12', actor: { id: 'alice', bot: false }, addressed: 'mention' },
  );
  assert.equal(toTrigger(comment({ body: 'no mention here' }), options, since)?.addressed, null);
  assert.equal(toTrigger(comment({ body: 'mail @stoxasticfan or see foo@stoxastic' }), options, since)?.addressed, null);
  assert.equal(toTrigger(comment({ body: `T1 is ready ${MARKER}` }), options, since), null, 'its own comment');
  assert.equal(toTrigger(comment({ created_at: '2025-12-31T00:00:00Z' }), options, since), null, 'an old comment that was edited');
  assert.equal(toTrigger(comment({ user: { login: 'dependabot[bot]', type: 'Bot' } }), options, since)?.actor.bot, true);

  const lineComment = toTrigger(comment({ issue_url: undefined, pull_request_url: 'https://api.github.test/repos/acme/app/pulls/20', id: 5 }), options, since)!;
  assert.deepEqual([lineComment.id, lineComment.thread], ['github:review-comment:5', 'acme/app#20']);

  const issue = toTrigger({ ...comment({ issue_url: undefined, id: 99 }), number: 15, title: 'Login is flaky' }, options, since)!;
  assert.equal(issue.id, 'github:issue:99');
  assert.equal(issue.thread, 'acme/app#15');
  assert.match(issue.text, /^Login is flaky\n\nHey @stoxastic/);
});

test('the GitHub source starts from now, then reads issues, comments and followed pull requests through gh', async () => {
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const source = new GitHubSource(options, 30, async (args, stdin) => {
    calls.push({ args, stdin });
    if (args[0] === 'api') {
      return JSON.stringify(args.at(-1)!.includes('/issues/comments') ? [[comment({ updated_at: '2026-01-03T00:00:00Z' })]] : [[]]);
    }
    if (args[1] === 'list') {
      return JSON.stringify([
        { number: 20, headRefName: 'stoxastic/t1-fix', state: 'OPEN', url: 'https://github.test/acme/app/pull/20' },
        { number: 21, headRefName: 'someone-else', state: 'OPEN', url: 'https://github.test/acme/app/pull/21' },
      ]);
    }
    if (args[1] === 'view') return JSON.stringify(view({ number: Number(args[2]) }));
    return '';
  });
  const first = await source.poll(undefined, []);
  assert.equal(first.triggers.length, 0);
  assert.equal(calls.length, 0, 'history is not replayed on first start');

  const next = await source.poll('2026-01-01T00:00:00Z', ['acme/app#20', 'other/repo#5', 'local/x']);
  assert.equal(next.cursor, '2026-01-03T00:00:00Z');
  assert.deepEqual(next.pullRequests, [
    { number: 20, branch: 'stoxastic/t1-fix', thread: 'acme/app#20', state: 'open', url: 'https://github.test/acme/app/pull/20' },
  ]);
  assert.deepEqual(next.triggers.map((trigger) => trigger.id).sort(), ['github:ci:20:abcdef1234:success', 'github:comment:7']);
  assert.ok(calls.some((call) => call.args.at(-1)!.startsWith('repos/acme/app/pulls/comments?since=')));
  assert.deepEqual(calls.filter((call) => call.args[1] === 'view').map((call) => call.args[2]), ['20'], 'only followed pull requests of this repository');

  await source.reply('acme/app#12', 'T1 is ready: done');
  assert.deepEqual(calls.at(-1)!.args, ['issue', 'comment', '12', '--repo', 'acme/app', '--body-file', '-']);
  assert.equal(calls.at(-1)!.stdin, `T1 is ready: done\n\n${MARKER}`);
});

function view(over: Partial<PullRequestView> = {}): PullRequestView {
  return {
    number: 20,
    url: 'https://github.test/acme/app/pull/20',
    state: 'OPEN',
    headRefOid: 'abcdef1234',
    mergedAt: null,
    closedAt: null,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [],
    ...over,
  };
}

test('a pull request becomes CI, review and merge triggers, each derived from what happened', () => {
  const ids = (v: PullRequestView) => pullRequestTriggers(v, options).map((trigger) => trigger.id);
  const pendingCheck = { __typename: 'StatusContext' as const, context: 'deploy', state: 'PENDING' };
  assert.deepEqual(ids(view({ statusCheckRollup: [] })), [], 'no checks, no CI result');
  assert.deepEqual(ids(view({ statusCheckRollup: [...view().statusCheckRollup, pendingCheck] })), [], 'CI fires only when every check is done');

  const failed = pullRequestTriggers(
    view({
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' },
        { __typename: 'StatusContext', context: 'deploy', state: 'ERROR' },
      ],
    }),
    options,
  );
  assert.equal(failed[0]!.id, 'github:ci:20:abcdef1234:failure');
  assert.deepEqual(failed[0]!.event, { kind: 'ci', conclusion: 'failure', sha: 'abcdef1234' });
  assert.match(failed[0]!.text, /^CI failed on abcdef1: test, deploy\./);
  assert.equal(failed[0]!.actor.bot, true);

  const reviews = pullRequestTriggers(
    view({
      statusCheckRollup: [],
      reviews: [
        { id: 'R1', author: { login: 'alice' }, body: 'Please rename the helper.', state: 'CHANGES_REQUESTED', submittedAt: '2026-01-02T00:00:00Z' },
        { id: 'R2', author: { login: 'alice' }, body: '', state: 'COMMENTED', submittedAt: '2026-01-02T00:00:00Z' },
        { id: 'R3', author: { login: 'alice' }, body: '', state: 'APPROVED', submittedAt: '2026-01-02T00:00:00Z' },
      ],
    }),
    options,
  );
  assert.deepEqual(reviews.map((trigger) => [trigger.id, trigger.actor.id, trigger.text, trigger.event]), [
    ['github:review:R1', 'alice', 'Review (changes requested): Please rename the helper.', undefined],
    ['github:review:R3', 'alice', 'Review (approved):', undefined],
  ]);

  const merged = pullRequestTriggers(view({ state: 'MERGED', mergedAt: '2026-01-04T00:00:00Z', statusCheckRollup: [] }), options);
  assert.deepEqual(merged.map((trigger) => [trigger.id, trigger.event]), [['github:merged:20:2026-01-04T00:00:00Z', { kind: 'merged' }]]);
});

test('with a checkout configured, each ticket works in a git worktree on its own branch', async () => {
  const { config, local, stateDir } = setup();
  const git = (...args: string[]) => run('git', args, { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const origin = join(stateDir, 'origin.git');
  const seed = join(stateDir, 'seed');
  const checkout = join(stateDir, 'checkout');
  await git('init', '--bare', '--initial-branch=trunk', origin);
  await git('clone', origin, seed);
  writeFileSync(join(seed, 'README'), 'hello');
  await git('-C', seed, 'add', '.');
  await git('-C', seed, 'commit', '-m', 'first');
  await git('-C', seed, 'push', 'origin', 'HEAD:trunk');
  await git('clone', origin, checkout);
  config.sources.github = { repo: 'acme/app', mention: '@stoxastic', allow: [], checkout };

  const seen: string[] = [];
  const executor = new Scripted(
    async (turn) => {
      seen.push((await run('git', ['-C', turn.dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim());
      seen.push(readFileSync(join(turn.dir, 'README'), 'utf8'));
      seen.push(turn.facts.join('\n'));
      return { sessionId: 's1', reports: [report('waiting')] };
    },
    async (turn) => {
      seen.push((await run('git', ['-C', turn.dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim());
      return { reports: [report('dropped')] };
    },
  );
  const thread = local.ask('fix the readme', 'alice');
  await new Runtime({ config, sources: [local], executor }).once();
  assert.equal(seen[0], 'stoxastic/t1-fix-the-readme');
  assert.equal(seen[1], 'hello');
  assert.match(seen[2]!, /Your branch: stoxastic\/t1-fix-the-readme\./);
  assert.match(seen[2]!, /Open pull requests against trunk\./);

  // The directory was removed by hand: the branch, and its commits, come back.
  rmSync(join(stateDir, 'work', 't1-fix-the-readme'), { recursive: true });
  local.ask('again', 'alice', thread);
  await new Runtime({ config, sources: [local], executor }).once();
  assert.equal(seen[3], 'stoxastic/t1-fix-the-readme');
});
