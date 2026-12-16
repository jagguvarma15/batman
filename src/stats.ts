// What the traces add up to. Pure: the terminal prints it and the panel draws it.

import { dayOf } from './core/limits.ts';
import { tokens } from './core/model.ts';
import type { Traced } from './trace.ts';

/** How one model has done. */
export interface ModelStats {
  model: string;
  tickets: number;
  /** Tickets it brought to ready. */
  ready: number;
  /** Tickets whose work was checked, and those that passed the first time. */
  proved: number;
  first: number;
  turns: number;
  /** The median ticket's tokens, and the median turn's length. */
  tokens: number;
  ms: number;
  calls: number;
  failed: number;
}

export interface DayStats {
  day: string;
  tokens: number;
  turns: number;
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0;
const modelOf = (end: { route?: string; model?: string }) => [end.route, end.model].filter(Boolean).join(' · ') || 'no provider';

/**
 * How each model has done, from every trace: how many tickets it brought to
 * ready, how often its work passed stoXastic's proof the first time, and what
 * that cost. A ticket counts for the model that last worked it.
 */
export function modelStats(traces: Traced[][]): ModelStats[] {
  const rows = new Map<string, Omit<ModelStats, 'tokens' | 'ms' | 'turns'> & { turns: number[]; tokens: number[] }>();
  for (const events of traces) {
    const ends = events.filter((event) => event.kind === 'end');
    const last = ends.at(-1);
    if (!last) continue;
    const model = modelOf(last);
    const row = rows.get(model) ?? { model, tickets: 0, ready: 0, proved: 0, first: 0, turns: [], tokens: [], calls: 0, failed: 0 };
    rows.set(model, row);
    row.tickets += 1;
    if (ends.some((end) => end.outcome === 'ready')) row.ready += 1;
    const proof = events.find((event) => event.kind === 'proof');
    if (proof) row.proved += 1;
    if (proof?.pass) row.first += 1;
    row.turns.push(...ends.map((end) => end.ms));
    row.tokens.push(ends.reduce((sum, end) => sum + tokens(end.usage), 0));
    const calls = events.filter((event) => event.kind === 'tool');
    row.calls += calls.length;
    row.failed += calls.filter((call) => !call.ok).length;
  }
  return [...rows.values()].map((row) => ({ ...row, turns: row.turns.length, tokens: median(row.tokens), ms: median(row.turns) }));
}

/** Tokens and turns on each of the last days, the quiet ones included. A turn counts on the day it ended. */
export function dailyStats(traces: Traced[][], now: Date, days = 30): DayStats[] {
  const out = new Map<string, DayStats>();
  for (let back = days - 1; back >= 0; back -= 1) {
    const day = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
    out.set(day, { day, tokens: 0, turns: 0 });
  }
  for (const event of traces.flat()) {
    const row = event.kind === 'end' ? out.get(dayOf(new Date(event.at))) : undefined;
    if (!row || event.kind !== 'end') continue;
    row.tokens += tokens(event.usage);
    row.turns += 1;
  }
  return [...out.values()];
}
