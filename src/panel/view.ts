// What the panel is told. Pure: the server reads the files and sends what these make of them.

import { usedBy, type Limits } from '../core/limits.ts';
import { stage, tokens, type State, type Ticket } from '../core/model.ts';
import { need, overview } from '../status.ts';
import { now, route, tell, writeUp } from '../story.ts';
import { dailyStats, modelStats } from '../stats.ts';
import type { Traced } from '../trace.ts';

/** How many ended tickets the overview lists. The rest are only counted. */
const MOST_ENDED = 50;

/** Where a person answers a ticket: its GitHub thread, or a command. */
export type Reply = { url: string; command?: undefined } | { command: string; url?: undefined };

export function replyTo(ticket: Ticket): Reply {
  const thread = ticket.threads[0] ?? '';
  const github = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(thread);
  if (ticket.source === 'github' && github) return { url: `https://github.com/${github[1]}/issues/${github[2]}` };
  const name = /^[\w./-]+$/.test(thread) ? thread : `'${thread.replaceAll("'", `'\\''`)}'`;
  return { command: `stoxastic ask --thread ${name} "your reply"` };
}

const row = (ticket: Ticket) => ({
  id: ticket.id,
  title: ticket.title,
  stage: stage(ticket),
  end: ticket.end?.reason,
  endedAt: ticket.end?.at,
  tokens: tokens(ticket.usage),
  thread: ticket.threads[0] ?? '',
  /** The last thing it reported, for a person who only reads the list. */
  said: ticket.reports.at(-1)?.summary,
});

/** All work at a glance. `eventsOf` gives what a ticket's trace recorded. */
export function overviewView(state: State, limits: Limits, at: Date, running: boolean, eventsOf: (id: string) => Traced[]) {
  const { needs, working, idle, ended, unsent, today } = overview(state, limits, at);
  const live = working.map((ticket) => ({ ...row(ticket), now: ticket.running ? now(tell(ticket, eventsOf(ticket.id), running)) : undefined }));
  // The state counts a turn's tokens when it ends. Until then they come from the turn itself.
  const using = live.reduce((sum, ticket) => sum + (ticket.now?.spent ?? 0), 0);
  return {
    running,
    needs: needs.map(({ ticket, label, text }) => ({ ...row(ticket), label, text })),
    working: live.map((ticket) => ({ ...ticket, tokens: ticket.tokens + (ticket.now?.spent ?? 0) })),
    idle: idle.map(row),
    ended: ended
      .toSorted((a, b) => (b.end?.at ?? '').localeCompare(a.end?.at ?? ''))
      .slice(0, MOST_ENDED)
      .map(row),
    endedCount: ended.length,
    unsent,
    today: { ...today, used: today.used + using },
  };
}

/** One ticket: where it stands, what was said, and the story of its work. */
export function ticketView(ticket: Ticket, limits: Limits, running: boolean, events: Traced[], changed: boolean) {
  const story = tell(ticket, events, running);
  const doing = now(story);
  return {
    running,
    ...row(ticket),
    need: need(ticket),
    reply: replyTo(ticket),
    from: ticket.mandate.actor,
    createdAt: ticket.createdAt,
    prs: ticket.prs,
    route: route(ticket, story),
    now: doing,
    // Against the limit, tokens count from when a person last restarted the work.
    budget: { used: usedBy(ticket) + (doing?.spent ?? 0), limit: limits.ticketTokens },
    messages: ticket.inputs.map(({ kind, from, text, at, delivered }) => ({ kind, from, text, at, delivered })),
    reports: ticket.reports,
    story,
    changed,
    writeUp: writeUp(ticket, story),
  };
}

/** What a ticket changed, with what its last reviewer said about it. */
export function changeView(diff: string | undefined, events: Traced[]) {
  const reviewed = events.findLast((event) => event.kind === 'proof' && event.verdict);
  return { diff: diff ?? '', findings: (reviewed?.kind === 'proof' && reviewed.verdict?.findings) || [] };
}

/** What all the work adds up to. */
export function statsView(traces: Traced[][], at: Date) {
  return { models: modelStats(traces), days: dailyStats(traces, at) };
}

export type OverviewView = ReturnType<typeof overviewView>;
export type TicketView = ReturnType<typeof ticketView>;
export type ChangeView = ReturnType<typeof changeView>;
export type StatsView = ReturnType<typeof statsView>;
