import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderStatus } from '../src/cli.ts';
import { applyReport, hold, intake, stopTicket } from '../src/core/engine.ts';
import { makePolicy } from '../src/core/gate.ts';
import type { Limits } from '../src/core/limits.ts';
import { emptyState, type Report, type State, type Ticket } from '../src/core/model.ts';
import { lock, runningPid } from '../src/lock.ts';
import { saveChange } from '../src/change.ts';
import { openPanel } from '../src/panel/server.ts';
import { replyTo } from '../src/panel/view.ts';
import { statePath } from '../src/runtime.ts';
import { overview } from '../src/status.ts';
import { saveState } from '../src/store.ts';
import { Trace } from '../src/trace.ts';

const limits: Limits = { turnMinutes: 60, ticketTokens: 1000, dailyTokens: 5000 };
const policy = makePolicy({ local: ['alice'] });

/** One ticket in each place work can stand: T1 paused, T2 asking, T3 blocked, T4 failed, T5 in review, T6 working, T7 waiting, T8 stopped. */
function everyStage(): State {
  const state = emptyState();
  const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, second)).toISOString();
  for (let n = 1; n <= 8; n += 1) {
    intake(state, { id: `t${n}`, source: 'local', thread: `local/${n}`, actor: { id: 'alice', bot: false }, addressed: 'direct', text: `task ${n}`, at: at(n) }, policy, at(n));
    for (const input of state.tickets[`T${n}`]!.inputs) input.delivered = true;
  }
  const report = (id: string, kind: Report['kind'], extra: Partial<Report> = {}) => applyReport(state, id, { kind, summary: `${kind} it is`, at: at(20), ...extra }, at(20));
  hold(state, 'T1', 'out of tokens', at(20));
  report('T2', 'waiting', { question: 'Which one?' });
  report('T3', 'blocked');
  report('T4', 'failed');
  state.tickets.T5!.prs.push({ number: 9, thread: 'acme/app#9', state: 'open', url: 'https://github.com/acme/app/pull/9' });
  report('T5', 'ready');
  state.tickets.T6!.running = true;
  report('T7', 'waiting');
  stopTicket(state, 'T8', at(21));
  for (const item of state.outbox) item.sent = true;
  return state;
}

/** A built app of two files, so these tests need no build. */
function builtApp(): string {
  const app = mkdtempSync(join(tmpdir(), 'stoxastic-app-'));
  mkdirSync(join(app, 'assets'));
  writeFileSync(join(app, 'index.html'), '<title>stoXastic</title><script type="module" src="/assets/app.js"></script>');
  writeFileSync(join(app, 'assets/app.js'), 'export {};');
  writeFileSync(join(app, 'notes.txt'), 'not part of the app');
  return app;
}

async function open() {
  const stateDir = mkdtempSync(join(tmpdir(), 'stoxastic-panel-'));
  const state = everyStage();
  saveState(statePath(stateDir), state);
  const panel = await openPanel({ stateDir, limits, app: builtApp() });
  const { origin, hash } = new URL(panel.url);
  const ask = (path: string, options: RequestInit = {}, key = hash.slice(1)) => fetch(`${origin}${path}`, { ...options, headers: key ? { authorization: `Bearer ${key}` } : {} });
  return { stateDir, state, panel, origin, ask };
}

test('the terminal and the panel tell the same: what needs a person, in order, then the rest', () => {
  const state = everyStage();
  const seen = overview(state, limits);
  const ids = (tickets: Ticket[]) => tickets.map((ticket) => ticket.id);
  assert.deepEqual(seen.needs.map((need) => `${need.ticket.id} ${need.label}: ${need.text}`), [
    'T1 Paused: out of tokens. Reply on its thread to let it continue.',
    'T2 Question: Which one?',
    'T3 Blocked: blocked it is',
    'T4 Failed: failed it is',
    'T5 Awaiting review: https://github.com/acme/app/pull/9',
  ]);
  assert.deepEqual([ids(seen.working), ids(seen.idle), ids(seen.ended)], [['T6'], ['T7'], ['T8']]);
  const terminal = renderStatus(state, limits);
  for (const need of seen.needs) assert.ok(terminal.includes(`${need.label}: ${need.text}`));
  assert.match(terminal, /In progress\n {2}T6 {2}task 6/);
  assert.match(terminal, /1 waiting on events, 1 ended\./);
});

test('without its key the panel gives out the empty app and nothing else', async () => {
  const { stateDir, panel, origin, ask } = await open();
  try {
    const page = await ask('/', {}, '');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.doesNotMatch(html, /task 1/);
    assert.ok(!html.includes(new URL(panel.url).hash.slice(1)), 'the page does not give its own key away');
    assert.match(page.headers.get('content-security-policy') ?? '', /^default-src 'none'; script-src 'self'; style-src 'self';/);

    assert.doesNotMatch(page.headers.get('content-security-policy') ?? '', /unsafe|http|\*/, 'nothing runs or loads but the app itself');
    for (const screen of ['/t/T6', '/t/T6/changes', '/insights']) assert.equal(await (await ask(screen, {}, '')).text(), html, screen);
    assert.match((await ask('/assets/app.js', {}, '')).headers.get('content-type') ?? '', /javascript/);

    for (const key of ['', 'wrong']) {
      for (const [path, method] of [['/api/overview', 'GET'], ['/api/stats', 'GET'], ['/api/tickets/T1', 'GET'], ['/api/tickets/T1/change', 'GET'], ['/api/tickets/T1/stop', 'POST']] as const) {
        const refused = await ask(path, { method }, key);
        assert.equal(refused.status, 401, `${method} ${path}`);
        assert.doesNotMatch(await refused.text(), /task 1/);
      }
    }
    assert.equal(existsSync(join(stateDir, 'commands.jsonl')), false, 'a worker cannot stop a ticket through it');
    assert.equal(new URL(origin).hostname, '127.0.0.1');
  } finally {
    await panel.close();
  }
});

test('the panel shows all work, and what each turn of a ticket did', async () => {
  const { stateDir, panel, ask } = await open();
  try {
    const trace = new Trace(stateDir);
    trace.write('T6', { kind: 'start', inputs: ['request'] });
    trace.write('T6', { kind: 'tool', name: 'Bash', input: 'npm test', ok: false, ms: 5 });
    trace.write('T6', { kind: 'end', outcome: 'unproven', ms: 9 });
    trace.write('T6', { kind: 'start', inputs: ['proof'] });
    trace.write('T6', { kind: 'tool', name: 'Read', input: '<img src=x>', ok: true, ms: 1 });

    const all = await (await ask('/api/overview')).json();
    assert.equal(all.running, false);
    assert.deepEqual(all.needs.map((ticket: { id: string }) => ticket.id), ['T1', 'T2', 'T3', 'T4', 'T5']);
    assert.equal(all.working[0].now, undefined, 'nothing runs, so nothing is happening now');
    assert.deepEqual([all.idle.length, all.ended[0].end, all.endedCount, all.today.limit], [1, 'stopped', 1, 5000]);

    const one = await (await ask('/api/tickets/T6')).json();
    assert.deepEqual(one.story.map((turn: { steps: Array<{ title: string }> }) => turn.steps.map((step) => step.title)), [['Ran the tests (failed)'], ['Read 1 file']]);
    assert.equal(one.messages[0].text, 'task 6');
    assert.deepEqual(one.budget, { used: 0, limit: 1000 });

    // Asked again with nothing new, it says only that.
    const first = await ask('/api/tickets/T6');
    const again = (etag: string) => fetch(first.url, { headers: { authorization: `Bearer ${new URL(panel.url).hash.slice(1)}`, 'if-none-match': etag } });
    assert.equal((await again(first.headers.get('etag')!)).status, 304);
    trace.write('T6', { kind: 'say', text: 'Found it.' });
    assert.equal((await again(first.headers.get('etag')!)).status, 200);

    const unlock = lock(stateDir);
    const live = await (await ask('/api/overview')).json();
    assert.equal(live.working[0].now.doing, 'Found it.', 'what it is doing shows in the list');
    unlock();

    assert.deepEqual(await (await ask('/api/tickets/T6/change')).json(), { diff: '', findings: [] });
    saveChange(stateDir, 'T6', 'diff --git a/a b/a\n');
    trace.write('T6', { kind: 'proof', pass: true, round: 1, failed: [], ms: 1, verdict: { pass: true, summary: 'Good.', findings: [{ severity: 'note', where: 'a:1', what: 'Nice.' }] } });
    const change = await (await ask('/api/tickets/T6/change')).json();
    assert.deepEqual([change.diff, change.findings[0].what], ['diff --git a/a b/a\n', 'Nice.']);
    assert.equal((await (await ask('/api/stats')).json()).models[0].tickets, 1);

    // A state file that cannot be read is said, and does not bring the panel down.
    writeFileSync(statePath(stateDir), '{"version": 2, "tick');
    assert.equal((await ask('/api/overview')).status, 500);
    assert.equal((await ask('/', {}, '')).status, 200);
  } finally {
    await panel.close();
  }
});

test('a panel that was never built says how to build it', async () => {
  await assert.rejects(openPanel({ stateDir: tmpdir(), limits, app: join(tmpdir(), 'no-such-app') }), /npm run build:panel/);
});

test('a ticket is looked up by its id, never by a path', async () => {
  const { panel, ask } = await open();
  try {
    for (const path of ['/api/tickets/T99', '/api/tickets/..%2Fstate', '/api/tickets/__proto__', '/api/tickets/T1%2F..%2FT2', '/api/tickets/%', '/api/tickets/T1/changes', '/api/nothing', '/state.json', '/notes.txt', '/assets/..%2Findex.html', '/t/T1/nothing']) {
      assert.equal((await ask(path)).status, 404, path);
    }
  } finally {
    await panel.close();
  }
});

test('a stop from the panel goes the way of stoxastic stop, and ended work has nothing to stop', async () => {
  const { stateDir, panel, ask } = await open();
  try {
    const before = readFileSync(statePath(stateDir), 'utf8');
    assert.equal((await ask('/api/tickets/T6/stop')).status, 405, 'looking at it stops nothing');
    assert.equal((await ask('/api/tickets/T8/stop', { method: 'POST' })).status, 409);
    assert.equal(existsSync(join(stateDir, 'commands.jsonl')), false);

    const stopped = await ask('/api/tickets/T6/stop', { method: 'POST' });
    assert.equal(stopped.status, 202);
    assert.deepEqual(await stopped.json(), { running: false }, 'it says when nothing is there to act on it yet');
    assert.equal(readFileSync(join(stateDir, 'commands.jsonl'), 'utf8'), '{"stop":"T6"}\n');
    assert.equal(readFileSync(statePath(stateDir), 'utf8'), before, 'the panel never writes the state');
  } finally {
    await panel.close();
  }
});

test('a person is sent to where a reply is read', () => {
  const ticket = (source: string, thread: string) => ({ source, threads: [thread] }) as Ticket;
  assert.deepEqual(replyTo(ticket('github', 'acme/app#7')), { url: 'https://github.com/acme/app/issues/7' });
  assert.deepEqual(replyTo(ticket('local', 'local/ab12')), { command: 'stoxastic ask --thread local/ab12 "your reply"' });
  assert.deepEqual(replyTo(ticket('local', "it's; here")), { command: `stoxastic ask --thread 'it'\\''s; here' "your reply"` });
});

test('one stoXastic works a state directory, and one that died does not count', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'stoxastic-lock-'));
  assert.equal(runningPid(stateDir), undefined);
  const unlock = lock(stateDir);
  assert.equal(runningPid(stateDir), process.pid);
  assert.throws(() => lock(stateDir), /already running here/);
  unlock();
  assert.equal(runningPid(stateDir), undefined);
  for (const left of ['', '0', 'nonsense', '99999999']) {
    writeFileSync(join(stateDir, 'runtime.pid'), left);
    assert.equal(runningPid(stateDir), undefined, JSON.stringify(left));
  }
});
