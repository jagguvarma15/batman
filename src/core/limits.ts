// What bounds the work. Pure: the runtime reads the clock and enforces.

import { tokens, type State, type Ticket } from './model.ts';

/** How far work may go before it is stopped. null means no limit. */
export interface Limits {
  /** How long one turn may run. */
  turnMinutes: number | null;
  /** Tokens one ticket may use before it is paused for a person. */
  ticketTokens: number | null;
  /** Tokens all tickets together may use in one day. */
  dailyTokens: number | null;
}

/** The local calendar day, which the daily limit counts in. */
export function dayOf(date: Date): string {
  const two = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Tokens a ticket has used against its limit: those since a person last restarted it. */
export const usedBy = (ticket: Ticket) => tokens(ticket.usage) - (ticket.budgetFrom ?? 0);

/** Tokens all tickets used on a day, in turns that have ended. */
export const usedOn = (state: State, day: string) => (state.spent?.day === day ? state.spent.tokens : 0);

/** Count a turn's tokens toward its day. */
export function charge(state: State, day: string, count: number): void {
  state.spent = { day, tokens: usedOn(state, day) + count };
}

/** A token count a person can read at a glance: 950, 12k, 1.5M. */
export function compact(count: number): string {
  if (count < 1000) return String(count);
  const [value, unit] = count < 999_500 ? [count / 1000, 'k'] : [count / 1_000_000, 'M'];
  return `${value < 10 ? Number(value.toFixed(1)) : Math.round(value)}${unit}`;
}
