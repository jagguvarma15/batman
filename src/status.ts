// Where all the work stands, for a person. Pure: the terminal and the panel both show this.

import { dayOf, usedOn, type Limits } from './core/limits.ts';
import { openPullRequests, stage, type Stage, type State, type Ticket } from './core/model.ts';

/** A ticket a person has to act on, and why. */
export interface Need {
  ticket: Ticket;
  label: string;
  text: string;
}

export interface Overview {
  needs: Need[];
  working: Ticket[];
  /** Open work that waits for an event, such as a CI result. */
  idle: Ticket[];
  ended: Ticket[];
  /** Replies written but not yet delivered to their threads. */
  unsent: number;
  /** Tokens used today, and how many may be. null means no limit. */
  today: { used: number; limit: number | null };
}

/** Why a ticket needs a person, when it does. */
export function need(ticket: Ticket): Omit<Need, 'ticket'> | undefined {
  const last = ticket.reports.findLast((report) => report.kind !== 'progress');
  switch (stage(ticket)) {
    case 'paused':
      return { label: 'Paused', text: `${ticket.held?.reason}. Reply on its thread to let it continue.` };
    case 'needs-answer':
      return { label: 'Question', text: last?.question ?? '' };
    case 'blocked':
      return { label: 'Blocked', text: last?.summary ?? '' };
    case 'failed':
      return { label: 'Failed', text: last?.summary ?? '' };
    case 'review':
      return { label: 'Awaiting review', text: openPullRequests(ticket).map((pr) => pr.url).join(' ') };
    default:
      return undefined;
  }
}

/** The order people are asked in: what stands still comes before what is done. */
const ORDER: Stage[] = ['paused', 'needs-answer', 'blocked', 'failed', 'review'];

export function overview(state: State, limits?: Limits, now = new Date()): Overview {
  const tickets = Object.values(state.tickets);
  const at = (...stages: Stage[]) => stages.flatMap((wanted) => tickets.filter((ticket) => stage(ticket) === wanted));
  return {
    needs: at(...ORDER).flatMap((ticket) => {
      const why = need(ticket);
      return why ? [{ ticket, ...why }] : [];
    }),
    working: at('working', 'queued'),
    idle: at('idle'),
    ended: at('ended'),
    unsent: state.outbox.filter((item) => !item.sent).length,
    today: { used: usedOn(state, dayOf(now)), limit: limits?.dailyTokens ?? null },
  };
}
