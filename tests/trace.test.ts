import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Ticket } from '../src/core/model.ts';
import { brief, Calls } from '../src/executor/calls.ts';
import { span } from '../src/span.ts';
import { renderStats, renderTrace, Trace, type Traced, type TraceEvent } from '../src/trace.ts';

/** A session message, as far as the tool-call reader reads one. */
const fed = (calls: Calls, type: string, content: unknown, from: { id?: string; by?: string } = {}) =>
  calls.read({ type, parent_tool_use_id: from.by ?? null, message: { id: from.id ?? 'm1', content } } as unknown as Parameters<Calls['read']>[0]);

test('a tool call is reported when it begins and when its result comes back, with how long it took and whether it worked', () => {
  let now = 1000;
  const calls = new Calls(() => now);
  const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input });
  const read = { name: 'Read', input: '/repo/src/login.ts' };
  const bash = { name: 'Bash', input: 'npm test' };
  assert.deepEqual(fed(calls, 'assistant', [{ type: 'text', text: 'Looking.' }, use('a', 'Read', { file_path: '/repo/src/login.ts' })]), [
    { kind: 'say', text: 'Looking.' },
    { kind: 'call', id: 'a', ...read },
  ]);
  // The same response can arrive again in a later part.
  assert.deepEqual(fed(calls, 'assistant', [{ type: 'text', text: 'Looking.' }, use('a', 'Read', { file_path: '/repo/src/login.ts' }), use('b', 'Bash', { command: 'npm test', description: 'Run the tests' })]), [{ kind: 'call', id: 'b', ...bash }]);
  now = 1012;
  assert.deepEqual(fed(calls, 'user', [{ type: 'tool_result', tool_use_id: 'a' }]), [{ kind: 'tool', id: 'a', ...read, ok: true, ms: 12 }]);
  now = 9200;
  assert.deepEqual(fed(calls, 'user', [{ type: 'tool_result', tool_use_id: 'b', is_error: true }]), [{ kind: 'tool', id: 'b', ...bash, ok: false, ms: 8200 }]);
  // A result nobody asked for, and plain text, are not tool calls.
  assert.deepEqual(fed(calls, 'user', [{ type: 'tool_result', tool_use_id: 'zzz' }]), []);
  assert.deepEqual(fed(calls, 'user', 'thanks'), []);
  assert.deepEqual(fed(calls, 'result', []), []);
});

test('what a worker says is kept, what it thinks is not, and a helper is known by the call that sent it', () => {
  const calls = new Calls(() => 0);
  assert.deepEqual(fed(calls, 'assistant', [{ type: 'thinking', thinking: 'They will not like this.' }, { type: 'text', text: '  ' }]), []);
  assert.deepEqual(fed(calls, 'assistant', [{ type: 'text', text: 'Looking.' }], { id: 'm2' }), [{ kind: 'say', text: 'Looking.' }]);
  assert.deepEqual(fed(calls, 'assistant', [{ type: 'text', text: 'Looking.' }], { id: 'm3' }), [{ kind: 'say', text: 'Looking.' }], 'the same words said later are said again');
  const long = fed(calls, 'assistant', [{ type: 'text', text: 'x'.repeat(5000) }], { id: 'm4' })[0];
  assert.equal(long?.kind === 'say' && long.text.length, 2000);

  const helper = fed(calls, 'assistant', [{ type: 'text', text: 'I will search.' }, { type: 'tool_use', id: 'g', name: 'Grep', input: { pattern: 'limit' } }], { id: 'm5', by: 'agent' });
  assert.deepEqual(helper, [{ kind: 'call', id: 'g', by: 'agent', name: 'Grep', input: 'limit' }]);
  assert.deepEqual(fed(calls, 'user', [{ type: 'tool_result', tool_use_id: 'g' }], { by: 'agent' }), [{ kind: 'tool', id: 'g', by: 'agent', name: 'Grep', input: 'limit', ok: true, ms: 0 }]);
});

test("a tool call's input is shown as its most telling part, on one line", () => {
  assert.equal(brief({ command: 'git status\n  --short', timeout: 5 }), 'git status --short');
  assert.equal(brief({ pattern: 'TODO', path: 'src' }), 'TODO');
  assert.equal(brief({ kind: 'ready', summary: 'Fixed.' }), 'ready');
  assert.equal(brief({ ok: true }), '{"ok":true}');
  assert.equal(brief(undefined), '""');
  assert.equal(brief({ command: 'x'.repeat(500) }).length, 160);
});

test('lengths of time read at a glance', () => {
  assert.deepEqual([80, 8200, 252_000, 3_840_000].map(span), ['80ms', '8.2s', '4m 12s', '1h 4m']);
});

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, second));
const ticket = { id: 'T1', title: 'fix the flaky login test', threads: ['local/abc'], state: 'open', usage: { input: 250_000, output: 3000 } } as Ticket;

test('a trace is appended per ticket and read back in order', () => {
  const trace = new Trace(mkdtempSync(join(tmpdir(), 'stoxastic-trace-')));
  assert.deepEqual(trace.tickets(), []);
  assert.deepEqual(trace.read('T1'), []);
  trace.write('T1', { kind: 'start', inputs: ['request'] }, at(0));
  trace.write('T1', { kind: 'tool', name: 'Bash', input: 'npm test', ok: false, ms: 8200 }, at(9));
  trace.write('T2', { kind: 'start', inputs: ['request'] }, at(1));
  assert.deepEqual(trace.tickets().sort(), ['T1', 'T2']);
  assert.deepEqual(trace.read('T1').map((event) => event.kind), ['start', 'tool']);
  assert.equal(trace.read('T1')[1]!.at, '2026-01-01T12:00:09.000Z');
});

const stamped = (events: TraceEvent[]): Traced[] => events.map((event, index) => ({ ...event, at: at(index).toISOString() }));

test('stoxastic show lays a ticket out turn by turn, tool by tool', () => {
  const events = stamped([
    { kind: 'start', inputs: ['request'] },
    { kind: 'say', text: 'The clock is\nthe culprit.' },
    { kind: 'call', id: 'a', name: 'Read', input: 'src/login.ts' },
    { kind: 'tool', id: 'a', name: 'Read', input: 'src/login.ts', ok: true, ms: 12 },
    { kind: 'tool', name: 'Bash', input: 'npm test', ok: false, ms: 8200 },
    { kind: 'end', outcome: 'waiting', ms: 252_000, route: 'ollama', model: 'qwen3-coder', usage: { input: 210_000, output: 3000 } },
    { kind: 'start', inputs: ['followup'] },
    { kind: 'stop', why: 'a turn ran for 60 minutes, the limit for one turn' },
    { kind: 'end', outcome: 'stopped', ms: 3_600_000, route: 'ollama', model: 'qwen3-coder', error: 'aborted' },
    { kind: 'start', inputs: ['followup'] },
  ]);
  const lines = renderTrace(ticket, events).split('\n');
  assert.deepEqual(lines.slice(0, 2), ['T1  fix the flaky login test', '    local/abc  ·  open  ·  250k in, 3k out']);
  assert.match(lines[3]!, /^Turn 1 {2}\d\d:\d\d:\d\d {2}ollama · qwen3-coder {2}· {2}4m 12s {2}· {2}210k in, 3k out {2}· {2}waiting$/);
  assert.deepEqual(lines.slice(4, 7), ['    "The clock is the culprit."', '    Read  src/login.ts  (12ms)', '  ✗ Bash  npm test  (8.2s)']);
  assert.match(lines[8]!, /^Turn 2 .* 1h 0m {2}· {2}no tokens counted {2}· {2}stopped$/);
  assert.deepEqual(lines.slice(9, 11), ['  Stopped: a turn ran for 60 minutes, the limit for one turn', '  Error: aborted']);
  assert.match(lines.at(-1)!, /^Turn 3 {2}\d\d:\d\d:\d\d {2}running, or cut off before it ended$/);
  assert.match(renderTrace(ticket, []), /Nothing has run on this ticket yet\.$/);
});

test('stoxastic stats says how each model has done', () => {
  const turn = (outcome: string, model: string, input: number, ms: number, failedCall = false) =>
    stamped([
      { kind: 'start', inputs: ['request'] },
      { kind: 'tool', name: 'Bash', input: 'npm test', ok: !failedCall, ms: 1 },
      { kind: 'end', outcome, ms, route: 'ollama', model, usage: { input, output: 0 } },
    ]);
  const proof = (pass: boolean) => stamped([{ kind: 'proof', pass, round: 1, failed: pass ? [] : ['check: npm test'], ms: 5 }]);
  const text = renderStats([
    // Its first proof failed, so it did not prove first time, though it got to ready.
    [...turn('waiting', 'big', 1000, 60_000, true), ...proof(false), ...turn('ready', 'big', 3000, 120_000), ...proof(true)],
    [...turn('failed', 'big', 9000, 180_000), ...proof(true)],
    turn('ready', 'small', 500, 5000),
    stamped([{ kind: 'start', inputs: ['request'] }]),
  ]);
  const lines = text.split('\n');
  assert.match(lines[0]!, /^Model\s+Tickets\s+Ready\s+Proved first time\s+Turns\s+Tokens\/ticket\s+Time\/turn\s+Tool errors$/);
  assert.match(lines[1]!, /^ollama · big\s+2\s+50%\s+50%\s+3\s+4k\s+2m 0s\s+33%$/);
  assert.match(lines[2]!, /^ollama · small\s+1\s+100%\s+-\s+1\s+500\s+5s\s+0%$/);
  assert.equal(renderStats([]), 'No turn has run yet.');
});
