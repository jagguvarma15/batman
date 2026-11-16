import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderStatus } from '../src/cli.ts';
import type { Config } from '../src/config.ts';
import type { Report } from '../src/core/model.ts';
import { turnPrompt, type Executor, type Turn, type TurnResult } from '../src/executor/executor.ts';
import { requestStop, Runtime, statePath } from '../src/runtime.ts';
import { GitHubSource, MARKER, toTrigger, type GitHubItem } from '../src/sources/github.ts';
import { LocalSource } from '../src/sources/local.ts';
import { loadState } from '../src/store.ts';

function setup(prepare?: string) {
  const stateDir = mkdtempSync(join(tmpdir(), 'batman-'));
  const config: Config = {
    stateDir,
    concurrency: 2,
    pollSeconds: 1,
    executor: { model: 'none', allowedTools: [], prepare },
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
  const { stateDir, config, local, replies } = setup('mkdir "$BATMAN_DIR" && echo "$BATMAN_TICKET" > "$BATMAN_DIR/prepared"');
  const executor = new Scripted(
    () => ({ sessionId: 's1', reports: [report('progress'), report('ready', { summary: 'Added the page.' })] }),
    () => ({ sessionId: 's1', reports: [report('dropped')] }),
  );
  const thread = local.ask('add a status page', 'alice');
  local.ask('add a status page', 'mallory');
  await new Runtime({ config, sources: [local], executor }).once();

  assert.equal(executor.turns.length, 1, 'only the allowed sender started work');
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

const options = { repo: 'acme/app', mention: '@batman' };
const comment = (over: Partial<GitHubItem> = {}): GitHubItem => ({
  id: 7,
  body: 'Hey @batman, fix this please',
  user: { login: 'alice', type: 'User' },
  created_at: '2026-01-02T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  html_url: 'https://github.test/acme/app/issues/12#issuecomment-7',
  issue_url: 'https://api.github.test/repos/acme/app/issues/12',
  ...over,
});

test('GitHub items become triggers; own, old and bot messages are handled before the domain', () => {
  const since = '2026-01-01T00:00:00.000Z';
  const trigger = toTrigger(comment(), options, since)!;
  assert.deepEqual(
    { id: trigger.id, thread: trigger.thread, actor: trigger.actor, addressed: trigger.addressed },
    { id: 'github:comment:7', thread: 'acme/app#12', actor: { id: 'alice', bot: false }, addressed: 'mention' },
  );
  assert.equal(toTrigger(comment({ body: 'no mention here' }), options, since)?.addressed, null);
  assert.equal(toTrigger(comment({ body: 'mail @batmanfan or see foo@batman' }), options, since)?.addressed, null);
  assert.equal(toTrigger(comment({ body: `T1 is ready ${MARKER}` }), options, since), null, 'its own comment');
  assert.equal(toTrigger(comment({ created_at: '2025-12-31T00:00:00Z' }), options, since), null, 'an old comment that was edited');
  assert.equal(toTrigger(comment({ user: { login: 'dependabot[bot]', type: 'Bot' } }), options, since)?.actor.bot, true);

  const issue = toTrigger({ ...comment({ issue_url: undefined, id: 99 }), number: 15, title: 'Login is flaky' }, options, since)!;
  assert.equal(issue.id, 'github:issue:99');
  assert.equal(issue.thread, 'acme/app#15');
  assert.match(issue.text, /^Login is flaky\n\nHey @batman/);
});

test('the GitHub source starts from now, then reads issues and comments through gh and replies with its marker', async () => {
  const calls: Array<{ args: string[]; stdin?: string }> = [];
  const source = new GitHubSource(options, 30, async (args, stdin) => {
    calls.push({ args, stdin });
    if (args[0] !== 'api') return '';
    return JSON.stringify(args.at(-1)!.includes('/comments') ? [[comment({ updated_at: '2026-01-03T00:00:00Z' })]] : [[]]);
  });
  const first = await source.poll(undefined);
  assert.equal(first.triggers.length, 0);
  assert.equal(calls.length, 0, 'history is not replayed on first start');

  const next = await source.poll('2026-01-01T00:00:00Z');
  assert.equal(next.triggers.length, 1);
  assert.equal(next.cursor, '2026-01-03T00:00:00Z');
  assert.match(calls[0]!.args.at(-1)!, /^repos\/acme\/app\/issues\?state=all&since=2026-01-01T00%3A00%3A00Z/);

  await source.reply('acme/app#12', 'T1 is ready: done');
  assert.deepEqual(calls.at(-1)!.args, ['issue', 'comment', '12', '--repo', 'acme/app', '--body-file', '-']);
  assert.equal(calls.at(-1)!.stdin, `T1 is ready: done\n\n${MARKER}`);
});
