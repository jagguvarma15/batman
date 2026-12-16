// A ticket's trace, told as a story: what was done, in steps a person can
// follow. Pure, and worked out from what was recorded alone. No model writes
// any of it, so it costs nothing and says nothing that did not happen.

import { compact } from './core/limits.ts';
import { stage, tokens, type Report, type Ticket, type Usage } from './core/model.ts';
import { span } from './span.ts';
import { turns, type Traced } from './trace.ts';

/** One tool call. Without `ms` it is running, or was cut off. */
export interface Call {
  id: string;
  /** Set on a helper's call: the id of the call that sent the helper. */
  by?: string;
  name: string;
  input: string;
  /** What it was for. */
  work: Work;
  /** When it began. */
  at: string;
  ms?: number;
  ok?: boolean;
  /** The tokens the turn had used when it came back. */
  spent?: number;
}

type ProofEvent = Extract<Traced, { kind: 'proof' }>;

export interface Step {
  /** Stays the same while the story grows. */
  id: string;
  kind: 'work' | 'proof';
  title: string;
  /** All of what the worker said, when the title is only its beginning. */
  said?: string;
  /** What its calls add up to. */
  summary: string;
  calls: Call[];
  at: string;
  ms: number;
  failed: number;
  /** How a proof went. Absent while it runs. */
  proof?: Omit<ProofEvent, 'kind' | 'at'>;
}

export interface Turn {
  number: number;
  at: string;
  /** Why it began. */
  title: string;
  steps: Step[];
  reports: Report[];
  /** True while it is being worked. A turn neither live nor ended was cut off. */
  live: boolean;
  /** What a limit that stopped it said. */
  stopped?: string;
  outcome?: string;
  error?: string;
  ms?: number;
  route?: string;
  model?: string;
  usage?: Usage;
}

export type Work = 'read' | 'search' | 'edit' | 'test' | 'command' | 'web' | 'helper' | 'plan' | 'report' | 'other';

const TOOLS: Record<string, Work> = {
  Read: 'read',
  NotebookRead: 'read',
  Grep: 'search',
  Glob: 'search',
  LS: 'search',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  WebFetch: 'web',
  WebSearch: 'web',
  Agent: 'helper',
  Task: 'helper',
  TodoWrite: 'plan',
};
/** A command that runs tests, by the runners people use. */
const TESTS = /\b((npm|pnpm|yarn|bun|deno|cargo|go|make|mix|swift|dotnet|rails|gradle|gradlew|mvn) (run )?(-\S+ )*test|node --test|pytest|jest|vitest|mocha|rspec|phpunit|playwright test|tox|ctest|unittest)\b/;

/** What a call was for. */
export function workOf(call: Pick<Call, 'name' | 'input'>): Work {
  const name = call.name.replace(/^review:/, '');
  if (name === 'Bash') return TESTS.test(call.input) ? 'test' : 'command';
  if (/^mcp__stoxastic__/.test(name)) return 'report';
  return TOOLS[name] ?? 'other';
}

const some = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const times = (n: number) => (n === 1 ? '' : n === 2 ? ' twice' : ` ${n} times`);

/** What calls add up to, in a few words: "Read 4 files, edited 1 file, ran the tests twice (1 failed)". */
export function summarize(calls: Call[]): string {
  // A helper's calls are the helper's work. What the worker did was send it.
  const own = calls.filter((call) => !call.by);
  const parts: string[] = [];
  const tell = (work: Work, say: (n: number, calls: Call[]) => string) => {
    const of = own.filter((call) => call.work === work);
    if (!of.length) return;
    const failed = of.filter((call) => call.ok === false).length;
    parts.push(say(of.length, of) + (failed ? (of.length === 1 ? ' (failed)' : ` (${failed} failed)`) : ''));
  };
  const different = (of: Call[]) => new Set(of.map((call) => call.input)).size;
  tell('plan', () => 'updated its plan');
  tell('helper', (n) => `sent ${some(n, 'helper')}`);
  tell('search', (n) => `searched${times(n)}`);
  tell('read', (_, of) => `read ${some(different(of), 'file')}`);
  tell('web', (n) => `looked on the web${times(n)}`);
  tell('edit', (_, of) => `edited ${some(different(of), 'file')}`);
  tell('test', (n) => `ran the tests${times(n)}`);
  tell('command', (n) => `ran ${some(n, 'command')}`);
  tell('other', (n, of) => (different(of.map((call) => ({ ...call, input: call.name }))) === 1 ? `used ${of[0]?.name}${times(n)}` : `used ${n} other tools`));
  if (!parts.length) tell('report', () => 'reported back');
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Calls that belong together when the worker said nothing about them: looking, changing, trying. */
const PHASE: Partial<Record<Work, string>> = { read: 'look', search: 'look', web: 'look', plan: 'look', test: 'try', command: 'try' };
const phaseOf = (call: Call) => PHASE[call.work] ?? call.work;

const LONGEST_TITLE = 140;

/** The beginning of what a worker said, as a heading, and all of it when there is more. */
export function heading(text: string): { title: string; said?: string } {
  const first = (text.split('\n').find((line) => line.trim()) ?? '').replace(/^[#>\s*-]+/, '').replace(/\*\*|`/g, '').trim();
  const sentence = first.length > LONGEST_TITLE ? (/^.{20,}?[.!?](?=\s)/.exec(first)?.[0] ?? first) : first;
  const title = (sentence.length > LONGEST_TITLE ? `${sentence.slice(0, LONGEST_TITLE - 1).trimEnd()}…` : sentence).replace(/:$/, '');
  return text.trim().replace(/:$/, '') === title ? { title } : { title, said: text.trim() };
}

const BEGAN: Record<string, string> = {
  request: 'Started on the request',
  followup: 'Picked up a reply',
  resume: 'Started again after a reply',
  recovery: 'Picked the work back up after a restart',
  proof: 'Went back to fix what the checks found',
};

const end = (call: Call) => Date.parse(call.at) + (call.ms ?? 0);

function tellTurn(events: Traced[], number: number, live: boolean, reports: Report[]): Turn {
  const steps: Step[] = [];
  const calls = new Map<string, Call>();
  const turn: Turn = { number, at: events[0]?.at ?? '', title: 'Worked', steps, reports, live };
  /** Set while the open step is under something the worker said, which its next calls then belong to. */
  let spoken = false;

  const open = (index: number, kind: Step['kind'], at: string, title = '', said?: string): Step => {
    const step: Step = { id: `${number}.${index}`, kind, title, ...(said !== undefined && { said }), summary: '', calls: [], at, ms: 0, failed: 0 };
    steps.push(step);
    return step;
  };
  /** The proof being told. Older traces do not say when one began, only what its reviewer did. */
  const proofStep = (index: number, at: string): Step => {
    const last = steps.at(-1);
    spoken = false;
    return last?.kind === 'proof' && !last.proof ? last : open(index, 'proof', at, 'Checking the work');
  };
  const place = (index: number, call: Call): void => {
    calls.set(call.id, call);
    if (call.name.startsWith('review:')) return void proofStep(index, call.at).calls.push(call);
    const last = steps.at(-1);
    const lead = last?.calls.find((other) => !other.by);
    const joins = last?.kind === 'work' && (spoken || call.by || call.work === 'report' || (lead && phaseOf(lead) === phaseOf(call)));
    (joins ? last : open(index, 'work', call.at)).calls.push(call);
  };

  for (const [index, event] of events.entries()) {
    switch (event.kind) {
      case 'start':
        turn.title = BEGAN[event.inputs.at(-1) ?? ''] ?? turn.title;
        break;
      case 'say': {
        const { title, said } = heading(event.text);
        open(index, 'work', event.at, title, said);
        spoken = true;
        break;
      }
      case 'call':
        place(index, { id: event.id, ...(event.by && { by: event.by }), name: event.name, input: event.input, work: workOf(event), at: event.at });
        break;
      case 'tool': {
        const { kind: _, at, ms, ok, spent, name, input } = event;
        const known = event.id ? calls.get(event.id) : undefined;
        const done = { ms, ok, ...(spent !== undefined && { spent }) };
        if (known) Object.assign(known, done);
        // Older traces hold a call only when it came back.
        else place(index, { id: event.id ?? `${number}.${index}`, ...(event.by && { by: event.by }), name, input, work: workOf(event), at: new Date(Date.parse(at) - ms).toISOString(), ...done });
        break;
      }
      case 'proving':
        proofStep(index, event.at);
        break;
      case 'proof': {
        const { kind: _, at, ...proof } = event;
        const step = proofStep(index, new Date(Date.parse(at) - event.ms).toISOString());
        step.proof = proof;
        step.title = proof.pass ? 'The work passed its checks' : 'The work did not pass, and was sent back';
        break;
      }
      case 'stop':
        turn.stopped = event.why;
        break;
      case 'end': {
        const { outcome, error, ms, route, model, usage } = event;
        Object.assign(turn, { outcome, error, ms, route, model, usage, live: false });
      }
    }
  }

  // Work that had nothing to check leaves a check that never came to anything.
  const told = steps.filter((step) => step.kind === 'work' || step.proof || step.calls.length || turn.live);
  for (const [index, step] of told.entries()) {
    step.summary = summarize(step.calls);
    step.title ||= step.summary;
    if (step.title === step.summary) step.summary = '';
    step.failed = step.calls.filter((call) => call.ok === false).length;
    const until = Math.max(Date.parse(step.at), ...step.calls.map(end));
    // Until the next step began, the worker was still on this one.
    const next = told[index + 1]?.at;
    step.ms = step.proof?.ms ?? (next ? Math.max(until, Date.parse(next)) : until) - Date.parse(step.at);
  }
  return { ...turn, steps: told };
}

/** Every turn of a ticket, told in steps. `working` is false when no stoXastic runs to be working it. */
export function tell(ticket: Ticket, events: Traced[], working = ticket.running): Turn[] {
  const all = turns(events);
  return all.map((turn, index) => {
    const from = turn[0]?.at ?? '';
    const to = all[index + 1]?.[0]?.at;
    const reports = ticket.reports.filter((report) => report.at >= from && (!to || report.at < to));
    return tellTurn(turn, index + 1, working && ticket.running && index === all.length - 1, reports);
  });
}

/** What a live turn is doing at this moment. */
export interface Now {
  /** When the turn began. */
  since: string;
  doing: string;
  checking: boolean;
  call?: Call;
  /** Tokens the turn has used, as of its last finished call. */
  spent?: number;
}

export function now(story: Turn[]): Now | undefined {
  const turn = story.at(-1);
  if (!turn?.live) return undefined;
  const step = turn.steps.at(-1);
  const all = turn.steps.flatMap((each) => each.calls);
  return {
    since: turn.at,
    doing: step?.title || 'Getting started',
    checking: step?.kind === 'proof' && !step.proof,
    call: step?.calls.findLast((call) => call.ms === undefined),
    spent: all.findLast((call) => call.spent !== undefined)?.spent,
  };
}

/** One station on the way from a request to its result. */
export interface Station {
  label: string;
  /** done; now: it is here; stuck: it stands still here; back: it was here and was sent back; ahead: not there yet. */
  at: 'done' | 'now' | 'stuck' | 'back' | 'ahead';
  note?: string;
}

const STUCK: Partial<Record<ReturnType<typeof stage>, string>> = { paused: 'paused', 'needs-answer': 'has a question', blocked: 'blocked', failed: 'failed' };
const ENDED = { merged: 'Merged', completed: 'Done', stopped: 'Stopped', closed: 'Closed', dropped: 'Dropped' };

/** Where a ticket stands on its way. A station it never came by is left out. */
export function route(ticket: Ticket, story: Turn[]): Station[] {
  const at = stage(ticket);
  const proofs = story.flatMap((turn) => turn.steps.flatMap((step) => (step.proof ? [step.proof] : [])));
  const proof = proofs.at(-1);
  const back = proofs.filter((each) => !each.pass).length;
  const sentBack = back ? `sent back${times(back) || ' once'}` : undefined;
  const checking = now(story)?.checking ?? false;
  const busy = at === 'working' || at === 'queued';
  const settled = at === 'ended' || at === 'review';

  const stations: Station[] = [{ label: 'Asked', at: 'done' }];
  if (STUCK[at]) stations.push({ label: 'Working', at: 'stuck', note: STUCK[at] });
  else if (at === 'queued') stations.push({ label: 'Working', at: 'now', note: 'about to start' });
  else stations.push({ label: 'Working', at: at === 'working' && !checking ? 'now' : at === 'ended' && !story.length ? 'ahead' : 'done' });

  if (checking) stations.push({ label: 'Proof', at: 'now', note: sentBack });
  else if (proof && !proof.pass) stations.push({ label: 'Proof', at: 'back', note: sentBack });
  else if (proof && !busy) stations.push({ label: 'Proof', at: 'done', note: sentBack && `${sentBack}, then passed` });
  else if (!settled) stations.push({ label: 'Proof', at: 'ahead' });

  const reviewed = ticket.prs.length > 0;
  if (at === 'review') stations.push({ label: 'Review', at: 'now', note: 'with you' });
  else if (reviewed || (ticket.source === 'github' && !settled)) stations.push({ label: 'Review', at: ticket.end?.reason === 'merged' ? 'done' : 'ahead' });

  if (ticket.end) stations.push({ label: ENDED[ticket.end.reason], at: ticket.end.reason === 'merged' || ticket.end.reason === 'completed' ? 'done' : 'stuck' });
  else stations.push({ label: ticket.source === 'github' ? 'Merged' : 'Done', at: 'ahead' });
  // Work that ended by a person's word did not reach what was still ahead.
  return ticket.end ? stations.filter((station) => station.at !== 'ahead') : stations;
}

const quote = (text: string) => text.trim().split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');

/** A ticket's whole story as Markdown, to hand to somebody who was not there. */
export function writeUp(ticket: Ticket, story: Turn[]): string {
  const request = ticket.inputs.find((input) => input.kind === 'request') ?? ticket.inputs[0];
  const last = ticket.reports.findLast((report) => report.kind !== 'progress') ?? ticket.reports.at(-1);
  const steps = story.flatMap((turn) => turn.steps);
  const out = [`# ${ticket.id}: ${ticket.title}`, '', `Asked by ${ticket.mandate.actor}:`, '', quote(request?.text ?? ticket.title)];

  const where = ticket.end ? ENDED[ticket.end.reason] : { paused: 'Paused', 'needs-answer': 'Waiting for an answer', blocked: 'Blocked', failed: 'Failed', review: 'Ready for review', queued: 'About to start', working: 'In progress', idle: 'Waiting on an event', ended: 'Ended' }[stage(ticket)];
  out.push('', '## Result', '', `**${where}.** ${last?.question ?? last?.summary ?? ''}`.trim());
  for (const pr of ticket.prs) out.push('', `Pull request: ${pr.url} (${pr.state})`);

  const work = steps.filter((step) => step.kind === 'work');
  if (work.length) out.push('', '## What was done', '', ...work.map((step, index) => `${index + 1}. ${step.title}${step.summary ? ` _(${step.summary})_` : ''}`));

  const proofs = steps.flatMap((step) => (step.proof ? [step.proof] : []));
  if (proofs.length) out.push('', '## What was checked');
  for (const proof of proofs) {
    out.push('', `Round ${proof.round}: ${proof.pass ? 'passed' : 'sent back'}`, '');
    for (const check of proof.checks ?? []) out.push(`- \`${check.command}\` ${check.ok ? 'passed' : 'failed'} (${span(check.ms)})`);
    if (proof.verdict) out.push(`- Review: ${proof.verdict.summary}`, ...proof.verdict.findings.map((found) => `  - ${found.severity}${found.where ? `, ${found.where}` : ''}: ${found.what}`));
    if (proof.unreviewed) out.push(`- Not reviewed: ${proof.unreviewed}`);
    if (!proof.checks) out.push(...proof.failed.map((what) => `- ${what}`));
  }

  if (story.length) {
    const models = [...new Set(story.map((turn) => turn.model).filter(Boolean))].join(', ');
    const ms = story.reduce((sum, turn) => sum + (turn.ms ?? 0), 0);
    out.push('', '## Cost', '', `${some(story.length, 'turn')}, ${span(ms)}, ${compact(tokens(ticket.usage))} tokens${models ? `, ${models}` : ''}`);
  }
  return `${out.join('\n')}\n`;
}
