// The domain vocabulary. The README explains how the terms fit together.

/** How a message addressed the agent, if it did. */
export type Addressed = 'mention' | 'direct' | null;

export interface Actor {
  /** The sender's identifier as the Source gives it. Never mapped across Sources. */
  id: string;
  bot: boolean;
}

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
}

export type Strength = 'explicit' | 'inferred';

/** What happened to a Trigger. Every Trigger gets exactly one. */
export interface Disposition {
  id: string;
  triggerId: string;
  thread: string;
  kind: 'accept' | 'followup' | 'resume' | 'stop' | 'ignore';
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
  kind: 'request' | 'followup' | 'resume' | 'recovery';
  from: string;
  text: string;
  at: string;
  delivered: boolean;
  triggerId?: string;
}

export type EndReason = 'completed' | 'dropped' | 'stopped';

/** A unit of authorized work. */
export interface Ticket {
  id: string;
  /** Short name, also the name of its working directory. */
  name: string;
  title: string;
  source: string;
  thread: string;
  mandate: Mandate;
  state: 'open' | 'ended';
  end?: { reason: EndReason; at: string };
  inputs: Input[];
  reports: Report[];
  /** The Executor's session, kept so later turns continue the same conversation. */
  sessionId?: string;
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
  version: 1;
  seq: number;
  /** Each Source's read position, so a restart does not replay events. */
  cursors: Record<string, string>;
  triggers: Record<string, Trigger>;
  dispositions: Disposition[];
  tickets: Record<string, Ticket>;
  outbox: Outgoing[];
}

export type Stage = 'needs-answer' | 'blocked' | 'failed' | 'queued' | 'working' | 'idle' | 'ended';

export function emptyState(): State {
  return { version: 1, seq: 0, cursors: {}, triggers: {}, dispositions: [], tickets: {}, outbox: [] };
}

/** What a Ticket is waiting for. The first matching rule wins. */
export function stage(ticket: Ticket): Stage {
  if (ticket.state === 'ended') return 'ended';
  if (ticket.running) return 'working';
  if (ticket.inputs.some((input) => !input.delivered)) return 'queued';
  const last = ticket.reports.findLast((report) => report.kind !== 'progress');
  if (last?.kind === 'failed') return 'failed';
  if (last?.kind === 'blocked') return 'blocked';
  if (last?.question) return 'needs-answer';
  return 'idle';
}
