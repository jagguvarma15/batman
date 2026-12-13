// The domain vocabulary. The README explains how the terms fit together.

/** How a message addressed the agent, if it did. */
export type Addressed = 'mention' | 'direct' | null;

export interface Actor {
  /** The sender's identifier as the Source gives it. Never mapped across Sources. */
  id: string;
  bot: boolean;
}

/**
 * Something that happened to a pull request rather than a person's message.
 * It grants no authority: it reaches only the tickets already following its thread.
 */
export type TriggerEvent =
  | { kind: 'ci'; conclusion: 'success' | 'failure'; sha: string }
  | { kind: 'merged' }
  | { kind: 'closed' };

/** One immutable event from a Source. */
export interface Trigger {
  id: string;
  source: string;
  thread: string;
  actor: Actor;
  addressed: Addressed;
  text: string;
  at: string;
  url?: string;
  event?: TriggerEvent;
}

export type Strength = 'explicit' | 'inferred';

/** What happened to a Trigger. Every Trigger gets exactly one. */
export interface Disposition {
  id: string;
  triggerId: string;
  thread: string;
  kind: 'accept' | 'followup' | 'resume' | 'stop' | 'event' | 'ignore';
  reason: string;
  ticketIds: string[];
  at: string;
}

/** Why a Ticket's work may be done, and how far it may go. Immutable. */
export interface Mandate {
  policyVersion: string;
  strength: Strength;
  source: string;
  actor: string;
  triggerId: string;
  scope: string;
}

export type ReportKind = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped';

export interface Report {
  kind: ReportKind;
  summary: string;
  /** One concrete question a person must answer before work can continue. */
  question?: string;
  /** Where the result can be reviewed, such as a pull request. */
  url?: string;
  at: string;
}

/** Context delivered to a Ticket's Executor. */
export interface Input {
  id: string;
  kind: 'request' | 'followup' | 'resume' | 'recovery' | 'proof';
  from: string;
  text: string;
  at: string;
  delivered: boolean;
  triggerId?: string;
}

/** Tokens a model read and wrote. Input counts everything it was sent, cached or not. */
export interface Usage {
  input: number;
  output: number;
}

export const tokens = (usage?: Usage) => (usage ? usage.input + usage.output : 0);

export type EndReason = 'completed' | 'dropped' | 'stopped' | 'merged' | 'closed';

/** A pull request opened from a ticket's branch. */
export interface PullRequest {
  number: number;
  /** Its thread on the Source, such as owner/repo#12. */
  thread: string;
  state: 'open' | 'merged' | 'closed';
  url: string;
}

/** A unit of authorized work. */
export interface Ticket {
  id: string;
  /** Short name, also the name of its working directory. */
  name: string;
  title: string;
  source: string;
  /** Every thread this ticket follows. The first is where the request came from, and where replies go. */
  threads: string[];
  /** The branch its work is delivered on. A pull request from this branch belongs to this ticket. */
  branch: string;
  prs: PullRequest[];
  mandate: Mandate;
  state: 'open' | 'ended';
  end?: { reason: EndReason; at: string };
  inputs: Input[];
  reports: Report[];
  /** The Executor's session, kept so later turns continue the same conversation. */
  sessionId?: string;
  /** The model provider the session lives on. A session is only continued there. */
  sessionRoute?: string;
  /** Tokens used so far, across turns. */
  usage?: Usage;
  /** Set when a limit stopped the work. Only a person's message continues it; an event does not. */
  held?: { reason: string; at: string };
  /** The tokens already used when a person last restarted the work. The ticket's limit counts from here. */
  budgetFrom?: number;
  /** The commit its directory started from. What differs from it is the work to be proven. */
  base?: string;
  /** How many times in a row its work was sent back for failing its proof. */
  proofRounds?: number;
  /** Names the change that last passed its proof, so the same change is not proven twice. */
  proven?: string;
  running: boolean;
  createdAt: string;
}

/** A message waiting to be written back to a thread. */
export interface Outgoing {
  id: string;
  source: string;
  thread: string;
  text: string;
  sent: boolean;
  at: string;
}

export interface State {
  version: 2;
  seq: number;
  /** Each Source's read position, so a restart does not replay events. */
  cursors: Record<string, string>;
  triggers: Record<string, Trigger>;
  dispositions: Disposition[];
  tickets: Record<string, Ticket>;
  outbox: Outgoing[];
  /** Tokens all tickets used on one day, for the daily limit. */
  spent?: { day: string; tokens: number };
}

export type Stage = 'paused' | 'needs-answer' | 'blocked' | 'failed' | 'review' | 'queued' | 'working' | 'idle' | 'ended';

export function emptyState(): State {
  return { version: 2, seq: 0, cursors: {}, triggers: {}, dispositions: [], tickets: {}, outbox: [] };
}

/** What a Ticket is waiting for. The first matching rule wins. */
export function stage(ticket: Ticket): Stage {
  if (ticket.state === 'ended') return 'ended';
  if (ticket.running) return 'working';
  if (ticket.held) return 'paused';
  if (ticket.inputs.some((input) => !input.delivered)) return 'queued';
  const last = ticket.reports.findLast((report) => report.kind !== 'progress');
  if (last?.kind === 'failed') return 'failed';
  if (last?.kind === 'blocked') return 'blocked';
  if (last?.question) return 'needs-answer';
  if (last?.kind === 'ready' && openPullRequests(ticket).length > 0) return 'review';
  return 'idle';
}

export function openPullRequests(ticket: Ticket): PullRequest[] {
  return ticket.prs.filter((pr) => pr.state === 'open');
}

/** Where a ticket's replies go: the conversation the request came from. */
export function origin(ticket: Ticket): { source: string; thread: string } {
  return { source: ticket.source, thread: ticket.threads[0] ?? '' };
}
