import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compact } from './core/limits.ts';
import { tokens, type Ticket, type Usage } from './core/model.ts';
import type { Activity } from './executor/executor.ts';
import type { Checked } from './proof/checks.ts';
import type { Verdict } from './proof/review.ts';

/** One thing that happened while a ticket was worked. */
export type TraceEvent =
  /** A turn began, with these kinds of input. */
  | { kind: 'start'; inputs: string[] }
  /** What the session said or did. A finished call says how many tokens the turn had used by then. */
  | (Activity & { spent?: number })
  /** stoXastic began to check work its worker called ready. */
  | { kind: 'proving'; round: number }
  /** How that went. `failed` names what did not pass; the rest is the detail behind it. */
  | { kind: 'proof'; pass: boolean; round: number; failed: string[]; ms: number; usage?: Usage; checks?: Checked[]; verdict?: Verdict; unreviewed?: string }
  /** A limit stopped the turn. */
  | { kind: 'stop'; why: string }
  /** A turn ended. `outcome` is what it reported, or how it was cut short. */
  | { kind: 'end'; outcome: string; ms: number; route?: string; model?: string; usage?: Usage; error?: string };

export type Traced = TraceEvent & { at: string };

/**
 * What every turn did, one file per ticket, appended as it happens. The state
 * file says where work stands; the trace says how it got there.
 */
export class Trace {
  private dir: string;

  constructor(stateDir: string) {
    this.dir = join(stateDir, 'traces');
  }

  write(ticketId: string, event: TraceEvent, at = new Date()): void {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(join(this.dir, `${ticketId}.jsonl`), `${JSON.stringify({ at: at.toISOString(), ...event })}\n`);
  }

  read(ticketId: string): Traced[] {
    const path = join(this.dir, `${ticketId}.jsonl`);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Traced);
  }

  /** Every ticket that has a trace. */
  tickets(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((name) => name.endsWith('.jsonl')).map((name) => name.slice(0, -'.jsonl'.length));
  }
}

/** A length of time a person can read at a glance: 80ms, 8.2s, 4m 12s, 1h 4m. */
export function span(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const clock = (at: string) => new Date(at).toTimeString().slice(0, 8);
const used = (usage?: Usage) => (usage ? `${compact(usage.input)} in, ${compact(usage.output)} out` : 'no tokens counted');
const served = (event: { route?: string; model?: string }) => [event.route, event.model].filter(Boolean).join(' · ') || 'no provider';

/** The events of each turn, in order. A turn that never ended is one that is running or was cut off. */
export function turns(events: Traced[]): Traced[][] {
  const out: Traced[][] = [];
  for (const event of events) {
    if (event.kind === 'start' || out.length === 0) out.push([]);
    out.at(-1)?.push(event);
  }
  return out;
}

/** One ticket's work as a timeline: each turn, and each tool it called. */
export function renderTrace(ticket: Ticket, events: Traced[]): string {
  const state = ticket.state === 'ended' ? `ended: ${ticket.end?.reason}` : ticket.held ? 'paused' : 'open';
  const out = [`${ticket.id}  ${ticket.title}`, `    ${ticket.threads[0]}  ·  ${state}  ·  ${used(ticket.usage)}`];
  if (events.length === 0) return [...out, '', 'Nothing has run on this ticket yet.'].join('\n');
  for (const [index, turn] of turns(events).entries()) {
    const end = turn.find((event) => event.kind === 'end');
    const head = end?.kind === 'end' ? `${served(end)}  ·  ${span(end.ms)}  ·  ${used(end.usage)}  ·  ${end.outcome}` : 'running, or cut off before it ended';
    out.push('', `Turn ${index + 1}  ${clock(turn[0]?.at ?? '')}  ${head}`);
    const width = Math.max(4, ...turn.map((event) => (event.kind === 'tool' ? event.name.length : 0)));
    for (const event of turn) {
      if (event.kind === 'say') out.push(`    "${event.text.replace(/\s+/g, ' ')}"`);
      if (event.kind === 'tool') out.push(`  ${event.ok ? ' ' : '✗'} ${event.name.padEnd(width)}  ${event.input}  (${span(event.ms)})`);
      if (event.kind === 'proof') out.push(`  Proof ${event.pass ? 'passed' : `failed (round ${event.round}): ${event.failed.join('; ')}`}  (${span(event.ms)}${event.usage ? `, ${used(event.usage)}` : ''})`);
      if (event.kind === 'stop') out.push(`  Stopped: ${event.why}`);
      if (event.kind === 'end' && event.error) out.push(`  Error: ${event.error}`);
    }
  }
  return out.join('\n');
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0;
const share = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : '-');

/**
 * How each model has done, from every trace: how many tickets it brought to
 * ready, how often its work passed stoXastic's proof the first time, and what
 * that cost. A ticket counts for the model that last worked it.
 */
export function renderStats(traces: Traced[][]): string {
  const rows = new Map<string, { tickets: number; ready: number; proved: number; first: number; turns: number[]; tokens: number[]; calls: number; failed: number }>();
  for (const events of traces) {
    const ends = events.filter((event) => event.kind === 'end');
    const last = ends.at(-1);
    if (!last) continue;
    const row = rows.get(served(last)) ?? { tickets: 0, ready: 0, proved: 0, first: 0, turns: [], tokens: [], calls: 0, failed: 0 };
    rows.set(served(last), row);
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
  if (rows.size === 0) return 'No turn has run yet.';
  const table = [
    ['Model', 'Tickets', 'Ready', 'Proved first time', 'Turns', 'Tokens/ticket', 'Time/turn', 'Tool errors'],
    ...[...rows].map(([model, row]) => [
      model,
      String(row.tickets),
      share(row.ready, row.tickets),
      share(row.first, row.proved),
      String(row.turns.length),
      compact(median(row.tokens)),
      span(median(row.turns)),
      share(row.failed, row.calls),
    ]),
  ];
  return align(table);
}

/** Lay rows out in columns: the first left-aligned, the rest right-aligned. */
export function align(table: string[][]): string {
  const widths = (table[0] ?? []).map((_, column) => Math.max(...table.map((row) => (row[column] ?? '').length)));
  return table.map((row) => row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0))).join('  ').trimEnd()).join('\n');
}
