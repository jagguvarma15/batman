import type { ZodRawShape } from 'zod';
import type { Input, Report, Ticket, Usage } from '../core/model.ts';

/**
 * One thing a session did, told as it happens: it said something to whoever
 * follows its work, it began a tool call, or a call came back. What a model
 * thinks to itself is never among them.
 */
export type Activity =
  | { kind: 'say'; text: string }
  | ({ kind: 'call' } & Calling)
  | ({ kind: 'tool'; ok: boolean; ms: number } & Partial<Pick<Calling, 'id'>> & Omit<Calling, 'id'>);

export interface Calling {
  /** Joins a call's beginning to its end. */
  id: string;
  /** Set on a helper's call: the id of the call that sent the helper. */
  by?: string;
  name: string;
  /** Its input in one short line: the command, the file, the pattern. */
  input: string;
}

export interface Turn {
  ticket: Ticket;
  /** What to deliver this turn: everything so far on a first turn, only what is new afterwards. */
  inputs: Input[];
  /** The ticket's own working directory. */
  dir: string;
  signal: AbortSignal;
  /** Where the work goes: branch, repository, linked pull requests. */
  facts: string[];
  /** Called as the turn goes, with the tokens it has used so far, so a limit can stop it midway. */
  spent?(usage: Usage): void;
  /** Called with each thing the session does, for the trace. */
  did?(activity: Activity): void;
}

export interface TurnResult {
  sessionId?: string;
  reports: Report[];
  /** The worker's last words, used when it ends a turn without reporting. */
  finalText: string;
  error?: string;
  /** The model provider that served this turn, when one did. */
  route?: string;
  /** The model it served the turn with. */
  model?: string;
  /** Tokens this turn used. A turn that was cut short still says what it used up to then. */
  usage?: Usage;
  /** What the worker asked to have remembered about the repository. */
  notes?: string[];
}

/**
 * A question for a fresh session that has seen nothing of the work. It may
 * read the directory and change nothing, and it answers by calling one tool.
 */
export interface Consult {
  /** The kind of session, which decides the model it runs on. */
  role: 'review' | 'survey';
  dir: string;
  /** What the session is and how it must work. */
  instructions: string;
  prompt: string;
  /** The tool it answers through. */
  answer: { name: string; description: string; shape: ZodRawShape };
  signal: AbortSignal;
  spent?(usage: Usage): void;
  did?(activity: Activity): void;
}

export interface Consulted {
  /** What it answered, as the tool received it. Absent when it ended without answering. */
  answer?: unknown;
  error?: string;
  route?: string;
  model?: string;
  usage?: Usage;
}

/** One check that the executor can work, such as that a model provider answers and calls tools. */
export interface Probe {
  name: string;
  /** Resolves with a short detail; rejects with the fix. */
  run(): Promise<string>;
}

/**
 * Runs one turn of work on a Ticket. The Executor sits outside the domain: the
 * Ticket defines its own state from the reports, not from the session's.
 */
export interface Executor {
  run(turn: Turn): Promise<TurnResult>;
  /** Put a question to a fresh, read-only session. An executor without this cannot review work. */
  consult?(job: Consult): Promise<Consulted>;
  /** The checks to run before starting. The executor can work when at least one passes. */
  probes?(): Probe[];
  /** Release what the executor holds open. */
  close?(): Promise<void>;
}

/** The message a worker receives at the start of a turn. */
export function turnPrompt(turn: Turn): string {
  const { ticket } = turn;
  const header = [
    `Ticket ${ticket.id}: ${ticket.title}`,
    `Requested by ${ticket.mandate.actor} on ${ticket.source} (${ticket.threads[0]}).`,
    `Your working directory: ${turn.dir}`,
    ...turn.facts,
  ].join('\n');
  const labels = { request: 'Request', followup: 'Follow-up', resume: 'New message on finished work', recovery: 'Note', proof: 'Checks on your work' };
  const body = turn.inputs
    .map((input) => `<message kind="${labels[input.kind]}" from="${input.from}" at="${input.at}">\n${input.text}\n</message>`)
    .join('\n\n');
  return `${header}\n\n${body}`;
}
