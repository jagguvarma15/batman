import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ticket } from '../src/core/model.ts';
import { dailyStats } from '../src/stats.ts';
import { heading, now, route, summarize, tell, workOf, writeUp, type Call } from '../src/story.ts';
import type { Traced, TraceEvent } from '../src/trace.ts';

const second = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, n)).toISOString();
/** Events one second apart. */
const stamped = (events: TraceEvent[]): Traced[] => events.map((event, index) => ({ at: second(index), ...event }));
const ticket = (extra: Partial<Ticket> = {}) =>
  ({ id: 'T1', title: 'Fix the limit', source: 'local', threads: ['local/a'], prs: [], state: 'open', inputs: [], reports: [], running: false, mandate: { actor: 'alice' }, ...extra }) as unknown as Ticket;
const call = (id: string, name: string, input: string, by?: string): TraceEvent => ({ kind: 'call', id, name, input, ...(by && { by }) });
const back = (id: string, name: string, input: string, ok = true, spent?: number): TraceEvent => ({ kind: 'tool', id, name, input, ok, ms: 500, ...(spent && { spent }) });
const done = (name: string, input: string, ok?: boolean): Call => ({ id: name + input, name, input, work: workOf({ name, input }), at: second(0), ...(ok !== undefined && { ok, ms: 1 }) });

test('what the worker said heads the step its calls belong to', () => {
  const [turn] = tell(ticket(), stamped([
    { kind: 'start', inputs: ['request'] },
    { kind: 'say', text: 'The limit is applied twice, so I will look at both places:' },
    call('a', 'Read', 'a.ts'),
    back('a', 'Read', 'a.ts'),
    call('b', 'Bash', 'npm test'),
    back('b', 'Bash', 'npm test', false),
    { kind: 'say', text: 'Fixed.\n\nOnly the **second** one was needed.' },
    { kind: 'end', outcome: 'ready', ms: 7000 },
  ]));
  assert.equal(turn!.title, 'Started on the request');
  assert.deepEqual(turn!.steps.map(({ title, said, summary, failed, ms }) => ({ title, said, summary, failed, ms })), [
    { title: 'The limit is applied twice, so I will look at both places', said: undefined, summary: 'Read 1 file, ran the tests (failed)', failed: 1, ms: 5000 },
    { title: 'Fixed.', said: 'Fixed.\n\nOnly the **second** one was needed.', summary: '', failed: 0, ms: 0 },
  ]);
  assert.equal(turn!.live, false);
});

test('an older trace, with no words and only finished calls, is told by what was done', () => {
  const tool = (name: string, input: string, ok = true): TraceEvent => ({ kind: 'tool', name, input, ok, ms: 1000 });
  const turns = tell(ticket(), stamped([
    { kind: 'start', inputs: ['request'] },
    tool('Read', 'a.ts'), tool('Grep', 'limit'), tool('Read', 'a.ts'),
    tool('Edit', 'a.ts'),
    tool('Bash', 'npm test', false), tool('Bash', 'npm test'), tool('mcp__stoxastic__report', 'ready'),
    tool('review:Grep', 'limit'),
    { kind: 'proof', pass: false, round: 1, failed: ['check: npm test'], ms: 2000 },
    { kind: 'end', outcome: 'unproven', ms: 9000 },
    { kind: 'start', inputs: ['proof'] },
  ]));
  assert.deepEqual(turns[0]!.steps.map((step) => step.title), ['Searched, read 1 file', 'Edited 1 file', 'Ran the tests twice (1 failed)', 'The work did not pass, and was sent back']);
  assert.equal(turns[0]!.steps[3]!.calls.length, 1, 'what the reviewer looked at is part of the proof');
  assert.equal(turns[0]!.steps[0]!.calls[0]!.at, second(0), 'a call began as long ago as it took');
  assert.equal(turns[1]!.title, 'Went back to fix what the checks found');
});

test('a live turn says what it is doing now, and one cut off does not', () => {
  const events = stamped([
    { kind: 'start', inputs: ['request'] },
    { kind: 'say', text: 'Running the tests.' },
    call('a', 'Read', 'a.ts'),
    back('a', 'Read', 'a.ts', true, 4200),
    call('b', 'Bash', 'npm test'),
  ]);
  const working = ticket({ running: true });
  assert.deepEqual(now(tell(working, events)), { since: second(0), doing: 'Running the tests.', checking: false, call: { id: 'b', name: 'Bash', input: 'npm test', work: 'test', at: second(4) }, spent: 4200 });
  assert.equal(now(tell(working, events, false)), undefined, 'no stoXastic runs, so nothing is happening');
  const checking = [...events, ...stamped([{ kind: 'proving', round: 1 }])];
  assert.equal(now(tell(working, checking))!.checking, true);
  // Work with nothing to check leaves no empty check behind.
  const ended = tell(ticket(), [...checking, ...stamped([{ kind: 'end', outcome: 'ready', ms: 1 }])]);
  assert.deepEqual(ended[0]!.steps.map((step) => step.kind), ['work']);
});

test("a helper's calls stay with the step that sent it, and are not counted as the worker's", () => {
  const [turn] = tell(ticket(), stamped([{ kind: 'start', inputs: [] }, call('h', 'Agent', 'Find it'), call('g', 'Grep', 'limit', 'h'), back('g', 'Grep', 'limit'), back('h', 'Agent', 'Find it')]));
  assert.deepEqual(turn!.steps.map((step) => [step.title, step.calls.length]), [['Sent 1 helper', 2]]);
});

test('calls are summed up in words, whatever was run', () => {
  assert.equal(summarize([done('Read', 'a'), done('Read', 'b'), done('Read', 'a'), done('Write', 'c'), done('Bash', 'ls', false), done('Skill', 'x')]), 'Read 2 files, edited 1 file, ran 1 command (failed), used Skill');
  assert.equal(summarize([done('mcp__stoxastic__report', 'ready')]), 'Reported back');
  assert.equal(summarize([]), '');
  for (const command of ['npm test', 'npm run test', 'cd app && pytest -q', 'node --test tests/a.ts', 'cargo test', 'npx vitest run', 'go test ./...']) assert.equal(workOf({ name: 'Bash', input: command }), 'test', command);
  for (const command of ['cat tests/a.ts', 'git commit -m "Test it"', 'ls test', 'npm install']) assert.equal(workOf({ name: 'Bash', input: command }), 'command', command);
});

test('a heading is the beginning of what was said, and never more than a line', () => {
  assert.deepEqual(heading('## Plan\n\n- one'), { title: 'Plan', said: '## Plan\n\n- one' });
  const long = `${'word '.repeat(10)}ends. ${'more '.repeat(40)}`;
  assert.equal(heading(long).title, `${'word '.repeat(10)}ends.`);
  assert.equal(heading('x'.repeat(300)).title.length, 140);
  assert.equal(heading('seven77 '.repeat(40)).title, `${'seven77 '.repeat(17).trim()}…`, 'a word is kept whole or left out');
});

test('where a ticket stands is told as a way from the request to its result', () => {
  const told = (item: Ticket, events: TraceEvent[] = []) => route(item, tell(item, stamped(events))).map((station) => `${station.label} ${station.at}${station.note ? ` (${station.note})` : ''}`);
  const proof = (pass: boolean): TraceEvent => ({ kind: 'proof', pass, round: 1, failed: [], ms: 1 });
  const start: TraceEvent = { kind: 'start', inputs: ['request'] };
  const pr = { number: 1, thread: 'a/b#1', state: 'open' as const, url: 'https://github.com/a/b/pull/1' };
  const ready = { kind: 'ready' as const, summary: 'Done.', at: second(9) };
  assert.deepEqual(told(ticket({ running: true, source: 'github' }), [start]), ['Asked done', 'Working now', 'Proof ahead', 'Review ahead', 'Merged ahead']);
  assert.deepEqual(told(ticket({ running: true }), [start, { kind: 'proving', round: 1 }]), ['Asked done', 'Working done', 'Proof now', 'Done ahead']);
  assert.deepEqual(told(ticket({ running: true }), [start, proof(false), start]), ['Asked done', 'Working now', 'Proof back (sent back once)', 'Done ahead']);
  assert.deepEqual(told(ticket({ source: 'github', prs: [pr], reports: [ready] }), [start, proof(false), proof(true)]), ['Asked done', 'Working done', 'Proof done (sent back once, then passed)', 'Review now (with you)', 'Merged ahead']);
  assert.deepEqual(told(ticket({ source: 'github', prs: [{ ...pr, state: 'merged' }], state: 'ended', end: { reason: 'merged', at: second(9) } }), [start, proof(true)]), ['Asked done', 'Working done', 'Proof done', 'Review done', 'Merged done']);
  assert.deepEqual(told(ticket({ state: 'ended', end: { reason: 'stopped', at: second(9) } }), [start]), ['Asked done', 'Working done', 'Stopped stuck']);
  assert.deepEqual(told(ticket({ held: { reason: 'out of tokens', at: second(9) } }), [start]), ['Asked done', 'Working stuck (paused)', 'Proof ahead', 'Done ahead']);
});

test('a ticket can be written up for somebody who was not there', () => {
  const item = ticket({
    state: 'ended', end: { reason: 'completed', at: second(9) }, usage: { input: 11_000, output: 1000 },
    inputs: [{ id: 'i', kind: 'request', from: 'alice', text: 'Fix the limit.\nPlease.', at: second(0), delivered: true }],
    reports: [{ kind: 'ready', summary: 'Every result is returned.', at: second(5) }],
  });
  const events = stamped([
    { kind: 'start', inputs: ['request'] },
    { kind: 'say', text: 'Raising the limit.' },
    back('a', 'Edit', 'a.ts'),
    { kind: 'proof', pass: true, round: 1, failed: [], ms: 900, checks: [{ command: 'npm test', ok: true, ms: 800, output: '' }], verdict: { pass: true, summary: 'Does what was asked.', findings: [{ severity: 'note', where: 'a.ts:3', what: 'Could be a constant.' }] } },
    { kind: 'end', outcome: 'ready', ms: 60_000, model: 'opus' },
  ]);
  assert.equal(writeUp(item, tell(item, events)), `# T1: Fix the limit

Asked by alice:

> Fix the limit.
> Please.

## Result

**Done.** Every result is returned.

## What was done

1. Raising the limit. _(Edited 1 file)_

## What was checked

Round 1: passed

- \`npm test\` passed (800ms)
- Review: Does what was asked.
  - note, a.ts:3: Could be a constant.

## Cost

1 turn, 1m 0s, 12k tokens, opus
`);
});

test('days without work are counted too, so a quiet week looks quiet', () => {
  const at = (day: number) => new Date(2026, 0, day, 12).toISOString();
  const ended = (day: number, input: number): Traced => ({ at: at(day), kind: 'end', outcome: 'ready', ms: 1, usage: { input, output: 0 } });
  assert.deepEqual(dailyStats([[ended(1, 5)], [ended(3, 10), ended(3, 20)]], new Date(2026, 0, 4, 9), 3), [
    { day: '2026-01-02', tokens: 0, turns: 0 },
    { day: '2026-01-03', tokens: 30, turns: 2 },
    { day: '2026-01-04', tokens: 0, turns: 0 },
  ]);
});
