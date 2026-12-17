// A state with one ticket in each place work can stand, for tests that show it.

import { applyReport, hold, intake, stopTicket } from '../src/core/engine.ts';
import { makePolicy } from '../src/core/gate.ts';
import type { Limits } from '../src/core/limits.ts';
import { emptyState, type Report, type State } from '../src/core/model.ts';

export const limits: Limits = { turnMinutes: 60, ticketTokens: 1000, dailyTokens: 5000 };
const policy = makePolicy({ local: ['alice'] });

/** One ticket in each place work can stand: T1 paused, T2 asking, T3 blocked, T4 failed, T5 in review, T6 working, T7 waiting, T8 stopped. */
export function everyStage(): State {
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
