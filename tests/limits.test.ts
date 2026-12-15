import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { charge, compact, dayOf, usedBy, usedOn } from '../src/core/limits.ts';
import { emptyState, type Ticket } from '../src/core/model.ts';
import { Meter } from '../src/executor/meter.ts';

function limitsOf(limits?: object) {
  const dir = mkdtempSync(join(tmpdir(), 'stoxastic-limits-'));
  writeFileSync(join(dir, 'stoxastic.config.json'), JSON.stringify(limits ? { limits } : {}));
  return loadConfig(join(dir, 'stoxastic.config.json'), {}).limits;
}

test('every limit is on unless the config says otherwise; null removes one', () => {
  assert.deepEqual(limitsOf(), { turnMinutes: 60, ticketTokens: 20_000_000, dailyTokens: 200_000_000 });
  assert.deepEqual(limitsOf({ turnMinutes: 15, dailyTokens: null }), { turnMinutes: 15, ticketTokens: 20_000_000, dailyTokens: null });
  // Zero would stop everything, and a misspelt name would leave a limit off without saying so.
  assert.throws(() => limitsOf({ ticketTokens: 0 }));
  assert.throws(() => limitsOf({ ticketToken: 5 }));
});

test("a ticket's limit counts the tokens used since a person last restarted it", () => {
  const ticket = { usage: { input: 900, output: 100 } } as Ticket;
  assert.equal(usedBy(ticket), 1000);
  assert.equal(usedBy({ ...ticket, budgetFrom: 700 }), 300);
  assert.equal(usedBy({} as Ticket), 0);
});

test('the daily limit counts in local calendar days and starts again each day', () => {
  const state = emptyState();
  const late = dayOf(new Date(2026, 0, 5, 23, 59));
  assert.equal(late, '2026-01-05');
  charge(state, late, 400);
  charge(state, late, 100);
  assert.equal(usedOn(state, late), 500);
  const next = dayOf(new Date(2026, 0, 6, 0, 1));
  assert.equal(usedOn(state, next), 0);
  charge(state, next, 7);
  assert.deepEqual(state.spent, { day: '2026-01-06', tokens: 7 });
});

test('token counts are written so they read at a glance', () => {
  assert.deepEqual([0, 950, 1000, 1200, 12_400, 999_400, 999_600, 1_500_000, 20_000_000, 200_000_000].map(compact), ['0', '950', '1k', '1.2k', '12k', '999k', '1M', '1.5M', '20M', '200M']);
});

/** A session message, as far as the meter reads one. */
const fed = (meter: Meter, message: object) => meter.read(message as Parameters<Meter['read']>[0]);
const started = (id: string, usage: object, parent: string | null = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_start', message: { id, usage } } });
const finished = (usage: object, parent: string | null = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_delta', usage } });

test("a turn's tokens are counted while it runs: what was sent when a response starts, what was written when it ends", () => {
  const meter = new Meter();
  assert.equal(fed(meter, started('m1', { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 1 })), false, 'a count is not final until the response ends');
  assert.deepEqual(meter.total(), { input: 1000, output: 1 });
  assert.equal(fed(meter, { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta' } }), false);
  // A count the provider leaves out at the end keeps the value it had at the start.
  assert.equal(fed(meter, finished({ output_tokens: 250, input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, server_tool_use: null })), true);
  assert.deepEqual(meter.total(), { input: 1000, output: 250 });
  // The finished message repeats a response already counted.
  assert.equal(fed(meter, { type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } }), false);

  // A provider that corrects its first count at the end is believed.
  fed(meter, started('m2', { input_tokens: 21_000, output_tokens: 0 }));
  fed(meter, finished({ input_tokens: 2000, output_tokens: 80 }));
  assert.deepEqual(meter.total(), { input: 3000, output: 330 });
});

test('a subagent answering at the same time is counted apart, and a response that never streamed is counted from its message', () => {
  const meter = new Meter();
  fed(meter, started('main', { input_tokens: 100, output_tokens: 0 }));
  fed(meter, started('sub', { input_tokens: 40, output_tokens: 0 }, 'toolu_1'));
  fed(meter, finished({ output_tokens: 7 }, 'toolu_1'));
  fed(meter, finished({ output_tokens: 30 }));
  assert.deepEqual(meter.total(), { input: 140, output: 37 });

  assert.equal(fed(meter, { type: 'assistant', message: { id: 'quiet', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: null } } }), true);
  assert.deepEqual(meter.total(), { input: 145, output: 39 });
  assert.equal(fed(meter, { type: 'result' }), false);
});
