// State transitions. Pure: no I/O, no clock unless one is passed in. The
// runtime persists the state after calling these.

import { gate, isAllowed, type Policy } from './gate.ts';
import { headline } from './headline.ts';
import { openPullRequests, origin, tokens, type Disposition, type EndReason, type Input, type PullRequest, type Report, type State, type Ticket, type Trigger } from './model.ts';

const STOP = /^(please\s+)?(stop|cancel|abort)(\s+(it|this|that|work|working|please))*[.!]?$/i;

const clock = () => new Date().toISOString();

function nextId(state: State, prefix: string): string {
  state.seq += 1;
  return `${prefix}${state.seq}`;
}

/** The message without the leading mentions that addressed it. */
export function requestText(text: string): string {
  return text.replace(/^(\s*@[\w[\]-]+)+[\s,:]*/, '').trim();
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 5)
    .join('-')
    .slice(0, 40);
}

function record(
  state: State,
  trigger: Trigger,
  kind: Disposition['kind'],
  reason: string,
  now: string,
  ticketIds: string[] = [],
): Disposition {
  const disposition = { id: nextId(state, 'D'), triggerId: trigger.id, thread: trigger.thread, kind, reason, ticketIds, at: now };
  state.dispositions.push(disposition);
  return disposition;
}

function say(state: State, where: { source: string; thread: string }, text: string, now: string): void {
  state.outbox.push({ id: nextId(state, 'O'), source: where.source, thread: where.thread, text, sent: false, at: now });
}

function addInput(state: State, ticket: Ticket, kind: Input['kind'], from: string, text: string, now: string, triggerId?: string): void {
  ticket.inputs.push({ id: nextId(state, 'I'), kind, from, text, at: now, delivered: false, triggerId });
}

function end(ticket: Ticket, reason: EndReason, now: string): void {
  ticket.state = 'ended';
  ticket.end = { reason, at: now };
  delete ticket.held;
}

/** A person restarted paused or ended work: the pause lifts, and the ticket's token limit counts from here. */
function restart(ticket: Ticket): void {
  delete ticket.held;
  ticket.budgetFrom = tokens(ticket.usage);
}

export function ticketsOn(state: State, thread: string): Ticket[] {
  return Object.values(state.tickets).filter((ticket) => ticket.threads.includes(thread));
}

/** Open tickets that have something to deliver, no turn running, and no limit holding them. */
export function pending(state: State): Ticket[] {
  return Object.values(state.tickets).filter(
    (ticket) => ticket.state === 'open' && !ticket.running && !ticket.held && ticket.inputs.some((input) => !input.delivered),
  );
}

/**
 * Take one Trigger in. Idempotent: a Trigger seen before returns null and
 * changes nothing, so accepting it twice creates one Ticket.
 */
export function intake(state: State, trigger: Trigger, policy: Policy, now = clock()): Disposition | null {
  if (state.triggers[trigger.id]) return null;
  state.triggers[trigger.id] = trigger;
  if (trigger.event) return event(state, trigger, now);

  const verdict = gate(trigger, policy);
  if (!verdict.admitted) return record(state, trigger, 'ignore', verdict.reason, now);

  // A ticket a person stopped receives nothing more; work there needs a new accept.
  const live = ticketsOn(state, trigger.thread).filter((ticket) => ticket.end?.reason !== 'stopped');
  const open = live.filter((ticket) => ticket.state === 'open');
  const text = requestText(trigger.text);

  if (trigger.addressed && STOP.test(text)) {
    if (open.length === 0) return record(state, trigger, 'ignore', 'asked to stop, but nothing is running on this thread', now);
    for (const ticket of open) end(ticket, 'stopped', now);
    const ids = open.map((ticket) => ticket.id);
    say(state, trigger, `Stopped ${ids.join(', ')}.`, now);
    return record(state, trigger, 'stop', `${trigger.actor.id} asked to stop`, now, ids);
  }

  // Later discussion reaches the work without anyone addressing the agent again.
  if (open.length > 0) {
    for (const ticket of open) {
      // A person's message is the go-ahead that paused work waits for.
      if (ticket.held) restart(ticket);
      addInput(state, ticket, 'followup', trigger.actor.id, trigger.text, now, trigger.id);
    }
    return record(state, trigger, 'followup', 'delivered to the open work on this thread', now, open.map((ticket) => ticket.id));
  }

  // An ended ticket keeps its mandate; a message to the agent resumes it if the mandate still
  // holds. Talk that goes on around finished work, such as a "thanks", is not a request for more.
  const ended = live.at(-1);
  if (ended && verdict.strength === 'explicit' && isAllowed(policy, ended.mandate.source, ended.mandate.actor)) {
    ended.state = 'open';
    delete ended.end;
    restart(ended);
    addInput(state, ended, 'resume', trigger.actor.id, trigger.text, now, trigger.id);
    return record(state, trigger, 'resume', 'resumed the ended work on this thread', now, [ended.id]);
  }

  if (verdict.strength !== 'explicit') {
    return record(state, trigger, 'ignore', 'not addressed to the agent, and proactive work is not enabled', now);
  }
  if (!text) return record(state, trigger, 'ignore', 'addressed the agent without a request', now);

  // Tickets are numbered on their own, so people see T1, T2, T3.
  const id = `T${Object.keys(state.tickets).length + 1}`;
  const ticket: Ticket = {
    id,
    name: [id.toLowerCase(), slug(text)].filter(Boolean).join('-'),
    title: headline((text.split('\n')[0] ?? '').trimEnd(), 80),
    source: trigger.source,
    threads: [trigger.thread],
    branch: '',
    prs: [],
    mandate: {
      policyVersion: policy.version,
      strength: 'explicit',
      source: trigger.source,
      actor: trigger.actor.id,
      triggerId: trigger.id,
      scope: text,
    },
    state: 'open',
    inputs: [],
    reports: [],
    running: false,
    createdAt: now,
  };
  ticket.branch = `stoxastic/${ticket.name}`;
  state.tickets[id] = ticket;
  addInput(state, ticket, 'request', trigger.actor.id, text, now, trigger.id);
  // Confirm once; after this the agent stays quiet until a person can use a result.
  say(state, origin(ticket), `On it. Tracking this as ${id}.`, now);
  return record(state, trigger, 'accept', verdict.reason, now, [id]);
}

/**
 * A pull request's CI result, merge or close. These skip the gate because they
 * grant nothing: they reach only tickets already following the pull request,
 * and never resume ended work.
 */
function event(state: State, trigger: Trigger, now: string): Disposition {
  const following = ticketsOn(state, trigger.thread).filter((ticket) => ticket.end?.reason !== 'stopped');
  const kind = trigger.event?.kind;

  if (kind === 'ci') {
    const open = following.filter((ticket) => ticket.state === 'open');
    if (open.length === 0) return record(state, trigger, 'ignore', 'no open work follows this pull request', now);
    for (const ticket of open) addInput(state, ticket, 'followup', 'ci', trigger.text, now, trigger.id);
    return record(state, trigger, 'event', trigger.text, now, open.map((ticket) => ticket.id));
  }

  const affected: Ticket[] = [];
  for (const ticket of following) {
    const pr = ticket.prs.find((candidate) => candidate.thread === trigger.thread);
    if (!pr || pr.state !== 'open' || (kind !== 'merged' && kind !== 'closed')) continue;
    pr.state = kind;
    affected.push(ticket);
    settle(state, ticket, now);
  }
  if (affected.length === 0) return record(state, trigger, 'ignore', 'no work follows this pull request', now);
  return record(state, trigger, 'event', `pull request ${kind}`, now, affected.map((ticket) => ticket.id));
}

/** Once none of a ticket's pull requests is open, the ticket ends with the outcome. */
function settle(state: State, ticket: Ticket, now: string): void {
  if (ticket.prs.length === 0 || openPullRequests(ticket).length > 0 || ticket.end?.reason === 'stopped') return;
  const reason = ticket.prs.some((pr) => pr.state === 'merged') ? 'merged' : 'closed';
  end(ticket, reason, now);
  // GitHub already shows the outcome; a conversation elsewhere hears it once.
  if (ticket.source !== 'github') say(state, origin(ticket), `${ticket.id} ${reason}: ${ticket.prs.at(-1)?.url}`, now);
}

/**
 * Link pull requests to tickets by branch. The worker's word is not needed and
 * not trusted: only a pull request from a ticket's own branch belongs to it.
 * Returns what was linked, for the log.
 */
export function linkPullRequests(state: State, found: Array<PullRequest & { branch: string }>, now = clock()): string[] {
  const linked: string[] = [];
  for (const { branch, ...pr } of found) {
    const ticket = Object.values(state.tickets).find((candidate) => candidate.branch === branch && candidate.end?.reason !== 'stopped');
    if (!ticket || ticket.prs.some((known) => known.thread === pr.thread)) continue;
    ticket.prs.push(pr);
    if (!ticket.threads.includes(pr.thread)) ticket.threads.push(pr.thread);
    // A pull request opened after the work was reported done brings it back for review.
    if (pr.state === 'open' && ticket.state === 'ended') {
      ticket.state = 'open';
      delete ticket.end;
    }
    settle(state, ticket, now);
    linked.push(`${ticket.id} <- ${pr.thread}`);
  }
  return linked;
}

/**
 * Apply an Executor's report. Only results a person can act on are written
 * back to the thread; progress and "nothing to do" stay silent.
 */
export function applyReport(state: State, ticketId: string, report: Report, now = clock()): void {
  const ticket = state.tickets[ticketId];
  if (!ticket || ticket.end?.reason === 'stopped') return;
  ticket.reports.push(report);

  // A follow-up that arrived mid-turn keeps the ticket open so it is not lost.
  const unread = ticket.inputs.some((input) => !input.delivered);
  const link = report.url ? `\n${report.url}` : '';
  switch (report.kind) {
    case 'progress':
      return;
    case 'waiting':
      if (report.question) say(state, origin(ticket), `${ticket.id} needs an answer: ${report.question}`, now);
      return;
    case 'ready':
      say(state, origin(ticket), `${ticket.id} is ready: ${report.summary}${link}`, now);
      // With a pull request open, the work is done when a person merges or closes it.
      if (!unread && openPullRequests(ticket).length === 0) end(ticket, 'completed', now);
      return;
    case 'blocked':
      say(state, origin(ticket), `${ticket.id} is blocked: ${report.summary}${report.question ? `\n${report.question}` : ''}${link}`, now);
      return;
    case 'failed':
      say(state, origin(ticket), `${ticket.id} failed: ${report.summary}`, now);
      return;
    case 'dropped':
      if (!unread) end(ticket, 'dropped', now);
      return;
  }
}

/** A stop given as a command, outside any thread. Returns false if there was nothing to stop. */
export function stopTicket(state: State, ticketId: string, now = clock()): boolean {
  const ticket = state.tickets[ticketId];
  if (!ticket || ticket.end?.reason === 'stopped') return false;
  end(ticket, 'stopped', now);
  say(state, origin(ticket), `Stopped ${ticket.id}.`, now);
  return true;
}

/**
 * A limit stopped a ticket's work. It stays open and says why, once; nothing
 * runs on it until a person replies. Returns false if there was nothing to pause.
 */
export function hold(state: State, ticketId: string, reason: string, now = clock()): boolean {
  const ticket = state.tickets[ticketId];
  if (!ticket || ticket.state !== 'open' || ticket.held) return false;
  ticket.held = { reason, at: now };
  say(state, origin(ticket), `${ticket.id} is paused: ${reason}. Reply here to let it continue.`, now);
  return true;
}

/** A turn was cut short from outside. The note makes the next turn pick the work up where it stopped. */
/**
 * The worker said ready, and the proof of it failed. The work goes back to the
 * worker with what was found, and no person hears of it. After `rounds` in a
 * row the person is told it is blocked, with what still fails. Returns whether
 * the worker gets another round.
 */
export function disprove(state: State, ticketId: string, findings: string, rounds: number, url?: string, now = clock()): boolean {
  const ticket = state.tickets[ticketId];
  if (!ticket || ticket.state !== 'open') return false;
  const round = (ticket.proofRounds ?? 0) + 1;
  if (round >= rounds) {
    delete ticket.proofRounds;
    const summary = `the work did not pass its checks after ${round} ${round === 1 ? 'try' : 'tries'}. Still failing:\n${findings}`;
    applyReport(state, ticketId, { kind: 'blocked', summary, url, at: now }, now);
    return false;
  }
  ticket.proofRounds = round;
  ticket.reports.push({ kind: 'progress', summary: `Said ready, but the proof failed (round ${round} of ${rounds}).`, at: now });
  const text = `You reported this work ready. Before anyone was told, it was checked, and it did not pass:\n\n${findings}\n\nFix what is listed, then report ready again. If a finding is wrong, say why in your report instead of working around it.`;
  addInput(state, ticket, 'proof', 'stoxastic', text, now);
  return true;
}

/** The work passed its proof: the next failure starts counting from one. `digest` names the change that passed. */
export function proven(state: State, ticketId: string, digest?: string): void {
  const ticket = state.tickets[ticketId];
  if (!ticket) return;
  delete ticket.proofRounds;
  if (digest) ticket.proven = digest;
}

export function interrupt(state: State, ticketId: string, why: string, now = clock()): void {
  const ticket = state.tickets[ticketId];
  if (!ticket || ticket.state !== 'open') return;
  addInput(state, ticket, 'recovery', 'stoxastic', `Your previous turn was stopped: ${why}. Check the state of your directory and continue.`, now);
}

/** After a restart: a turn that was running when the process died is delivered a note and runs again. */
export function recover(state: State, now = clock()): string[] {
  const interrupted = Object.values(state.tickets).filter((ticket) => ticket.running);
  for (const ticket of interrupted) {
    ticket.running = false;
    if (ticket.state === 'open') {
      addInput(state, ticket, 'recovery', 'stoxastic', 'Your previous turn was interrupted by a restart. Check the state of your directory and continue.', now);
    }
  }
  return interrupted.map((ticket) => ticket.id);
}
