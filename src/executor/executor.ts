import type { Input, Report, Ticket } from '../core/model.ts';

export interface Turn {
  ticket: Ticket;
  /** What to deliver this turn: everything so far on a first turn, only what is new afterwards. */
  inputs: Input[];
  /** The ticket's own working directory. */
  dir: string;
  signal: AbortSignal;
}

export interface TurnResult {
  sessionId?: string;
  reports: Report[];
  /** The worker's last words, used when it ends a turn without reporting. */
  finalText: string;
  error?: string;
}

/**
 * Runs one turn of work on a Ticket. The Executor sits outside the domain: the
 * Ticket defines its own state from the reports, not from the session's.
 */
export interface Executor {
  run(turn: Turn): Promise<TurnResult>;
}

/** The message a worker receives at the start of a turn. */
export function turnPrompt(turn: Turn): string {
  const { ticket } = turn;
  const header = [
    `Ticket ${ticket.id}: ${ticket.title}`,
    `Requested by ${ticket.mandate.actor} on ${ticket.source} (${ticket.thread}).`,
    `Your working directory: ${turn.dir}`,
  ].join('\n');
  const labels = { request: 'Request', followup: 'Follow-up', resume: 'New message on finished work', recovery: 'Note' };
  const body = turn.inputs
    .map((input) => `<message kind="${labels[input.kind]}" from="${input.from}" at="${input.at}">\n${input.text}\n</message>`)
    .join('\n\n');
  return `${header}\n\n${body}`;
}
