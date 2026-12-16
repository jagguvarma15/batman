import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { saveChange } from './change.ts';
import type { Config } from './config.ts';
import { applyReport, disprove, hold, interrupt, intake, linkPullRequests, pending, proven, recover, stopTicket } from './core/engine.ts';
import { makePolicy, type Policy } from './core/gate.ts';
import { charge, compact, dayOf, usedBy, usedOn } from './core/limits.ts';
import { openPullRequests, tokens, type Report, type State, type Ticket, type Usage } from './core/model.ts';
import { ProcessError, run } from './process.ts';
import type { Activity, Executor, TurnResult } from './executor/executor.ts';
import { learn } from './knowledge/learn.ts';
import { live, noteFacts, Notes } from './knowledge/notes.ts';
import { loadProfile, profileFacts, type Profile } from './knowledge/profile.ts';
import { changes, execIn, runChecks } from './proof/checks.ts';
import { prove, type Proof } from './proof/prover.ts';
import { confined, sandboxFor, type Confine } from './sandbox.ts';
import { MARKER } from './sources/github.ts';
import type { Source } from './sources/source.ts';
import { loadState, saveState } from './store.ts';
import { Trace, type TraceEvent } from './trace.ts';

export const statePath = (stateDir: string) => join(stateDir, 'state.json');
const commandsPath = (stateDir: string) => join(stateDir, 'commands.jsonl');

/** Ask the running agent to stop a ticket. Other processes never write the state file themselves. */
export function requestStop(stateDir: string, ticketId: string): void {
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(commandsPath(stateDir), `${JSON.stringify({ stop: ticketId })}\n`);
}

export interface RuntimeOptions {
  config: Config;
  sources: Source[];
  executor: Executor;
  log?: (line: string) => void;
  /** The clock the limits read. */
  now?: () => Date;
  /** The values of stoXastic's own keys. One of them in a worker's change blocks it. */
  known?: string[];
  /** How a command is run inside a ticket's confinement. */
  confine?: Confine;
}

/** A turn in flight. */
interface Active {
  done: Promise<void>;
  abort: AbortController;
  /** Tokens it has used so far. */
  spent: number;
}

/** Why a limit stopped a turn, and whether its ticket then waits for a person. */
interface Halt {
  why: string;
  pause: boolean;
}

const plus = (a?: Usage, b?: Usage): Usage | undefined => (a || b ? { input: (a?.input ?? 0) + (b?.input ?? 0), output: (a?.output ?? 0) + (b?.output ?? 0) } : undefined);

/** The report a turn ended on, when that report says the work is ready. It is the worker's claim, not yet a fact. */
const claimOf = (reports: Report[]) => {
  const last = reports.filter((report) => report.kind !== 'progress').at(-1);
  return last?.kind === 'ready' ? last : undefined;
};

/**
 * The loop that joins the parts: poll the Sources, pass each Trigger through
 * the engine, run a turn for every Ticket with something to deliver, and
 * write what a person should hear back to its thread.
 */
export class Runtime {
  readonly state: State;
  private config: Config;
  private sources: Source[];
  private executor: Executor;
  private policy: Policy;
  private log: (line: string) => void;
  private now: () => Date;
  private known: string[];
  private confine: Confine;
  private trace: Trace;
  private notes: Notes;
  /** What is known about the repository. Read once, and again after learning. */
  private profile?: Profile;
  private learning?: Promise<void>;
  /** How the setup went in each ticket's directory, for its worker to know. */
  private setups = new Map<string, string>();
  private active = new Map<string, Active>();
  /** The day the daily limit was last announced as reached, so the log says it once. */
  private fullOn?: string;
  private polledAt = new Map<string, number>();
  private flushing = false;
  private stopping = false;

  constructor(options: RuntimeOptions) {
    this.config = options.config;
    this.sources = options.sources;
    this.executor = options.executor;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => new Date());
    this.known = options.known ?? [];
    this.confine = options.confine ?? confined;
    this.trace = new Trace(this.config.stateDir);
    this.notes = new Notes(this.config.stateDir);
    this.profile = loadProfile(this.config.stateDir);
    this.policy = makePolicy({
      local: this.config.sources.local?.allow ?? [],
      github: this.config.sources.github?.allow ?? [],
    });
    this.state = loadState(statePath(this.config.stateDir));
    for (const id of recover(this.state)) this.log(`${id}: recovering a turn interrupted by a restart`);
    this.save();
  }

  private save(): void {
    saveState(statePath(this.config.stateDir), this.state);
  }

  /** One pass over everything. `force` polls every Source regardless of its interval. */
  async tick(force = false): Promise<void> {
    await this.poll(force);
    this.commands();
    for (const [id, turn] of this.active) {
      if (this.state.tickets[id]?.state === 'ended') turn.abort.abort();
    }
    const full = this.overDay();
    if (full && this.fullOn !== this.day()) {
      this.fullOn = this.day();
      this.log(`${full}; no turn starts until tomorrow`);
    }
    for (const ticket of pending(this.state)) {
      if (full || this.active.size >= this.config.concurrency) break;
      const over = this.overTicket(ticket);
      if (over) {
        this.pause(ticket, over);
        continue;
      }
      const turn: Active = { abort: new AbortController(), spent: 0, done: Promise.resolve() };
      this.active.set(ticket.id, turn);
      turn.done = this.work(ticket, turn);
    }
    await this.flush();
  }

  private day(): string {
    return dayOf(this.now());
  }

  /** Why this ticket may use no more tokens, if it may not. `more` counts a turn in flight. */
  private overTicket(ticket: Ticket, more = 0): string | undefined {
    const limit = this.config.limits.ticketTokens;
    const used = usedBy(ticket) + more;
    return limit !== null && used >= limit ? `this work has used ${compact(used)} tokens, and its limit is ${compact(limit)}` : undefined;
  }

  /** Why nothing may use more tokens today, if nothing may. Counts the turns in flight. */
  private overDay(): string | undefined {
    const limit = this.config.limits.dailyTokens;
    if (limit === null) return undefined;
    const used = usedOn(this.state, this.day()) + [...this.active.values()].reduce((sum, turn) => sum + turn.spent, 0);
    return used >= limit ? `all work today has used ${compact(used)} tokens, and the limit for one day is ${compact(limit)}` : undefined;
  }

  /** Add to the ticket's trace, with none of stoXastic's own keys in it. A trace that cannot be written never stops the work. */
  private record(ticket: Ticket, event: TraceEvent): void {
    try {
      const masked = JSON.parse(JSON.stringify(event), (_, value) => (typeof value === 'string' ? this.clean(value) : value)) as TraceEvent;
      this.trace.write(ticket.id, masked, this.now());
    } catch (error) {
      this.log(`${ticket.id}: could not write its trace: ${message(error)}`);
    }
  }

  /** Text without stoXastic's own keys. A short value would blank out ordinary words, so it is left. */
  private clean(text: string): string {
    return this.known.filter((key) => key.length >= 8).reduce((rest, key) => rest.replaceAll(key, '[key]'), text);
  }

  /** Add what a session said or did to the trace, with files named from the ticket's own directory. */
  private follow(ticket: Ticket, turn: Active, dir: string, activity: Activity): void {
    const told = activity.kind === 'say' ? activity : { ...activity, input: activity.input.replaceAll(`${dir}/`, '') };
    this.record(ticket, { ...told, ...(activity.kind === 'tool' && turn.spent > 0 && { spent: turn.spent }) });
  }

  /** Keep the ticket's change as it stands, for a person to read. Failing to never stops the work. */
  private async keepChange(ticket: Ticket, dir: string, upstream?: string): Promise<void> {
    try {
      const diff = await changes(execIn(dir, sandboxFor(dir, this.config), this.confine), ticket.base, upstream);
      saveChange(this.config.stateDir, ticket.id, diff && this.clean(diff));
    } catch (error) {
      this.log(`${ticket.id}: could not keep its change: ${message(error)}`);
    }
  }

  private pause(ticket: Ticket, reason: string): void {
    if (!hold(this.state, ticket.id, reason)) return;
    this.save();
    this.log(`${ticket.id}: paused (${reason})`);
  }

  /** Run until nothing is left to do. For one-shot use and tests. */
  async once(): Promise<void> {
    await this.tick(true);
    while (this.active.size > 0) {
      await Promise.race([...this.active.values()].map((turn) => turn.done));
      await this.tick(true);
    }
  }

  /** Run until the signal aborts. Turns in flight are interrupted and recovered on the next start. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.tick();
      await sleep(1000, undefined, { signal }).catch(() => {});
    }
    this.stopping = true;
    for (const turn of this.active.values()) turn.abort.abort();
    await Promise.allSettled([...this.active.values()].map((turn) => turn.done));
  }

  private async poll(force: boolean): Promise<void> {
    for (const source of this.sources) {
      const last = this.polledAt.get(source.name) ?? 0;
      if (!force && Date.now() - last < source.interval * 1000) continue;
      this.polledAt.set(source.name, Date.now());
      try {
        const follow = Object.values(this.state.tickets).flatMap((ticket) => openPullRequests(ticket).map((pr) => pr.thread));
        const { triggers, cursor, pullRequests } = await source.poll(this.state.cursors[source.name], follow);
        for (const link of linkPullRequests(this.state, pullRequests ?? [])) this.log(`linked ${link}`);
        for (const trigger of triggers) {
          const disposition = intake(this.state, trigger, this.policy);
          if (!disposition) continue;
          const tickets = disposition.ticketIds.length ? ` ${disposition.ticketIds.join(', ')}` : '';
          this.log(`${trigger.thread}: ${disposition.kind}${tickets} (${disposition.reason})`);
        }
        this.state.cursors[source.name] = cursor;
        this.save();
      } catch (error) {
        this.log(`${source.name}: poll failed: ${message(error)}`);
      }
    }
  }

  private commands(): void {
    const path = commandsPath(this.config.stateDir);
    if (!existsSync(path)) return;
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    const from = Number(this.state.cursors._commands ?? 0);
    if (lines.length <= from) return;
    for (const line of lines.slice(from)) {
      const command = JSON.parse(line) as { stop?: string };
      if (command.stop) this.log(stopTicket(this.state, command.stop) ? `${command.stop}: stopped by command` : `${command.stop}: nothing to stop`);
    }
    this.state.cursors._commands = String(lines.length);
    this.save();
  }

  private async work(ticket: Ticket, turn: Active): Promise<void> {
    const { signal } = turn.abort;
    // A session that never started has seen nothing, so it gets the whole history.
    const inputs = ticket.sessionId ? ticket.inputs.filter((input) => !input.delivered) : [...ticket.inputs];
    for (const input of ticket.inputs) input.delivered = true;
    ticket.running = true;
    this.save();
    this.log(`${ticket.id}: turn started (${ticket.title})`);
    this.record(ticket, { kind: 'start', inputs: inputs.map((input) => input.kind) });
    const started = Date.now();

    // The first limit a turn reaches stops it.
    let halt: Halt | undefined;
    const stop = (reached: Halt) => {
      if (halt) return;
      halt = reached;
      this.record(ticket, { kind: 'stop', why: reached.why });
      turn.abort.abort();
    };
    const minutes = this.config.limits.turnMinutes;
    let timer: NodeJS.Timeout | undefined;

    let result: TurnResult;
    // What stoXastic itself established about a claim of ready. `judged` says the question was settled, either way.
    let proof: Proof | undefined;
    let judged = false;
    let keep: (() => Promise<void>) | undefined;
    try {
      await this.learned(signal);
      const { dir, base } = await this.prepare(ticket);
      const upstream = base && `origin/${base}`;
      keep = () => this.keepChange(ticket, dir, upstream);
      if (minutes !== null) {
        const why = `a turn ran for ${minutes} minute${minutes === 1 ? '' : 's'}, the limit for one turn`;
        timer = setTimeout(() => stop({ why, pause: true }), minutes * 60_000);
      }
      const spent = (usage: Usage) => {
        turn.spent = tokens(usage);
        const over = this.overTicket(ticket, turn.spent);
        const full = over ? undefined : this.overDay();
        if (over) stop({ why: over, pause: true });
        // The day's limit is nobody's fault: the work waits for tomorrow, not for a person.
        else if (full) stop({ why: full, pause: false });
      };
      const did = (activity: Activity) => this.follow(ticket, turn, dir, activity);
      const facts = this.facts(ticket, base, await ownRepository(dir));
      result = await this.executor.run({ ticket, inputs, dir, signal, facts, spent, did });
      const claim = claimOf(result.reports);
      if (claim && !signal.aborted) {
        const worked = result.usage;
        proof = await this.prove(ticket, turn, dir, upstream, claim, (usage) => spent(plus(worked, usage)!));
        judged = !signal.aborted;
      }
    } catch (error) {
      result = { reports: [], finalText: '', error: message(error) };
    } finally {
      clearTimeout(timer);
    }
    // Off the turn's clock: work that finished in time is not stopped for this.
    await keep?.();

    this.active.delete(ticket.id);
    // Tokens are counted whatever became of the turn, so no restart or stop gets around a limit.
    // A review is work on the ticket like any other, and is counted with it.
    const usage = plus(result.usage, proof?.usage);
    if (usage) {
      ticket.usage = plus(ticket.usage, usage);
      charge(this.state, this.day(), tokens(usage));
    }
    const ended = (outcome: string) =>
      this.record(ticket, { kind: 'end', outcome, ms: Date.now() - started, route: result.route, model: result.model, usage, error: result.error });
    // Shutting down: leave the ticket marked running so the next start recovers it.
    if (this.stopping) {
      ended('interrupted');
      return void this.save();
    }

    ticket.running = false;
    if (result.sessionId) {
      ticket.sessionId = result.sessionId;
      ticket.sessionRoute = result.route;
    }
    // Written down now, used once a person has merged the work they came from.
    const noted = result.notes?.length ? this.notes.add(ticket.id, result.notes, this.now().toISOString()) : [];
    if (noted.length) this.log(`${ticket.id}: recorded ${noted.length} note${noted.length === 1 ? '' : 's'} about the repository (${noted.map((note) => note.id).join(', ')})`);
    // A claim of ready reaches a person only once it is proven. Until then it is held back.
    const claim = claimOf(result.reports);
    const reports = result.reports.filter((report) => report !== claim);
    let sentBack = false;
    if (claim && judged && proof && !proof.pass) {
      for (const report of reports) applyReport(this.state, ticket.id, report);
      sentBack = disprove(this.state, ticket.id, proof.findings.join('\n\n'), this.config.proof.rounds, claim.url);
    } else {
      if (claim && judged) reports.push(await this.accept(ticket, claim, proof));
      for (const report of reports) applyReport(this.state, ticket.id, report);
    }
    const reported = sentBack || reports.some((report) => report.kind !== 'progress') || (claim !== undefined && judged);
    if (halt && !reported) {
      // Not a failure of the work: it picks up where it stopped, once it may run again.
      interrupt(this.state, ticket.id, halt.why);
      if (halt.pause) this.pause(ticket, halt.why);
    } else if (!reported) {
      const said = result.finalText ? ` Its last words: ${result.finalText.slice(0, 500)}` : '';
      const summary = result.error ?? `the worker ended its turn without reporting.${said}`;
      applyReport(this.state, ticket.id, { kind: 'failed', summary, at: new Date().toISOString() });
    }
    // A ticket that is out of tokens says so now, rather than when the next event fails to wake it.
    const over = this.overTicket(ticket);
    if (over) this.pause(ticket, over);
    this.save();
    const last = sentBack ? 'unproven' : ticket.reports.at(-1)?.kind;
    const how = halt && !reported ? `stopped: ${halt.why}` : (last ?? 'no report');
    ended(halt && !reported ? 'stopped' : (last ?? 'failed'));
    this.log(`${ticket.id}: turn ended (${how})${result.route ? ` on ${result.route}` : ''}`);
    await this.flush();
  }

  /**
   * Establish whether work the worker called ready is ready. Whatever goes
   * wrong in the checking itself is said in the result, never thrown: a fault
   * in stoXastic must not turn finished work into failed work.
   */
  private async prove(ticket: Ticket, turn: Active, dir: string, upstream: string | undefined, claim: Report, spent: (usage: Usage) => void): Promise<Proof | undefined> {
    const started = Date.now();
    const { signal } = turn.abort;
    const round = (ticket.proofRounds ?? 0) + 1;
    let proof: Proof | undefined;
    this.record(ticket, { kind: 'proving', round });
    try {
      const asked = ticket.inputs.filter((input) => input.kind === 'request' || input.kind === 'followup' || input.kind === 'resume');
      // Without checks in the config, the ones learned from the repository are run.
      const checks = this.config.proof.checks.length ? this.config.proof.checks : (this.profile?.checks ?? []);
      proof = await prove({ ...this.config.proof, checks }, this.executor, {
        dir,
        exec: execIn(dir, sandboxFor(dir, this.config), this.confine),
        base: ticket.base,
        upstream,
        proven: ticket.proven,
        request: asked.map((input) => input.text).join('\n\n'),
        said: claim.summary,
        known: this.known,
        signal,
        spent,
        // The reviewer speaks through its verdict, which the proof keeps. Its calls show what it looked at.
        did: (activity) => activity.kind !== 'say' && this.follow(ticket, turn, dir, { ...activity, name: `review:${activity.name}` }),
      });
    } catch (error) {
      this.log(`${ticket.id}: its work could not be checked: ${message(error)}`);
      proof = { pass: true, checked: [`stoXastic could not check this work: ${message(error)}.`], findings: [], failed: [], checks: [], digest: '' };
    }
    if (proof && !signal.aborted) {
      const { pass, failed, checks, verdict, unreviewed, usage } = proof;
      this.record(ticket, { kind: 'proof', pass, round, failed, ms: Date.now() - started, usage, checks, verdict, unreviewed });
      this.log(`${ticket.id}: proof ${proof.pass ? 'passed' : `failed (${proof.failed.join('; ')})`}`);
    }
    return proof;
  }

  /** The claim of ready, as a person will read it: with what was checked, and with its pull request out of draft. */
  private async accept(ticket: Ticket, claim: Report, proof?: Proof): Promise<Report> {
    proven(this.state, ticket.id, proof?.digest || undefined);
    const lines = [claim.summary];
    if (proof?.checked.length) lines.push(`Checked: ${proof.checked.join(' ')}`);
    const source = this.sources.find((candidate) => candidate.name === ticket.source);
    try {
      await source?.promote?.(ticket.branch);
    } catch (error) {
      lines.push(`Its pull request is still a draft: stoXastic could not mark it ready (${message(error)}).`);
    }
    return { ...claim, summary: lines.join('\n') };
  }

  /**
   * Make the ticket's directory the first time. With a GitHub checkout
   * configured, it is a git worktree on the ticket's own branch; a configured
   * prepare command replaces that.
   */
  private async prepare(ticket: Ticket): Promise<{ dir: string; base?: string }> {
    const root = join(this.config.stateDir, 'work');
    const dir = join(root, ticket.name);
    const command = this.config.executor.prepare;
    const checkout = this.config.sources.github?.checkout;
    const base = !command && checkout ? await this.defaultBranch(checkout) : undefined;
    if (existsSync(dir)) return { dir, base };
    mkdirSync(root, { recursive: true });

    if (command) {
      const env = { ...process.env, STOXASTIC_DIR: dir, STOXASTIC_NAME: ticket.name, STOXASTIC_TICKET: ticket.id, STOXASTIC_BRANCH: ticket.branch };
      try {
        await run('sh', ['-c', command], { cwd: root, env, timeoutMs: 10 * 60 * 1000 });
      } catch (error) {
        throw new Error(`the prepare command failed: ${error instanceof ProcessError ? error.detail : message(error)}`);
      }
    } else if (checkout && base) {
      const git = (...args: string[]) => run('git', ['-C', checkout, ...args], { timeoutMs: 10 * 60 * 1000 });
      // A directory removed by hand leaves its worktree registered; forget it so the branch can be checked out again.
      await git('worktree', 'prune');
      const exists = await git('rev-parse', '--verify', '--quiet', `refs/heads/${ticket.branch}`).then(() => true, () => false);
      await (exists ? git('worktree', 'add', dir, ticket.branch) : git('worktree', 'add', '-b', ticket.branch, dir, `origin/${base}`));
    }
    mkdirSync(dir, { recursive: true });
    // Where the work starts. What differs from it later is the work to be proven.
    ticket.base = (await ownRepository(dir))
      ? await run('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD']).then((sha) => sha.trim() || undefined, () => undefined)
      : undefined;
    await this.setup(ticket, dir);
    return { dir, base };
  }

  /**
   * Make a fresh directory ready to build and test, so no turn is spent
   * finding out how. The commands are the config's, or the ones learned from
   * the repository. They run confined, like everything else in the directory.
   */
  private async setup(ticket: Ticket, dir: string): Promise<void> {
    const commands = this.config.executor.setup ?? this.profile?.setup ?? [];
    if (commands.length === 0) return;
    const results = await runChecks(commands, execIn(dir, sandboxFor(dir, this.config), this.confine), this.config.proof.checkMinutes).catch(() => []);
    const failed = results.filter((result) => !result.ok);
    const said = failed.length
      ? `stoXastic tried to set up your directory, and ${failed.map((result) => `\`${result.command}\` failed:\n${result.output.slice(-600)}`).join('\n')}\nSet it up yourself before you build or test.`
      : `stoXastic has set up your directory: ${commands.map((command) => `\`${command}\``).join(', ')} passed.`;
    this.setups.set(ticket.id, said);
    this.log(`${ticket.id}: setup ${failed.length ? `failed (${failed.map((result) => result.command).join('; ')})` : 'done'}`);
  }

  /**
   * Learn the repository before the first ticket is worked, when nothing is
   * known of it. Once per run: a survey that fails is not tried again for
   * every ticket, and never holds the work up.
   */
  private learned(signal: AbortSignal): Promise<void> {
    const checkout = this.config.sources.github?.checkout;
    if (this.profile || !checkout || !this.config.knowledge.auto || !this.executor.consult || this.config.executor.prepare) return Promise.resolve();
    this.learning ??= (async () => {
      try {
        const base = await this.defaultBranch(checkout);
        this.log('nothing is known about this repository yet; learning it first');
        const learned = await learn({ config: this.config, executor: this.executor, repo: checkout, ref: `origin/${base}`, signal, confine: this.confine, log: this.log, now: this.now });
        if (learned.usage) charge(this.state, this.day(), tokens(learned.usage));
        this.profile = learned.profile;
        this.log(learned.profile ? `learned the repository: ${learned.profile.setup.length} setup and ${learned.profile.checks.length} check commands passed` : `could not learn the repository: ${learned.error}`);
      } catch (error) {
        this.log(`could not learn the repository: ${message(error)}`);
      }
    })();
    return this.learning;
  }

  private bases = new Map<string, Promise<string>>();

  /** Fetch the checkout, then read its default branch, such as main. Once per checkout per process. */
  private defaultBranch(checkout: string): Promise<string> {
    let base = this.bases.get(checkout);
    if (!base) {
      base = (async () => {
        await run('git', ['-C', checkout, 'fetch', 'origin'], { timeoutMs: 10 * 60 * 1000 });
        const ref = await run('git', ['-C', checkout, 'rev-parse', '--abbrev-ref', 'origin/HEAD']).catch(() => {
          throw new Error(`cannot tell the default branch of ${checkout}; run: git -C ${checkout} remote set-head origin --auto`);
        });
        return ref.trim().replace(/^origin\//, '');
      })();
      base.catch(() => this.bases.delete(checkout));
      this.bases.set(checkout, base);
    }
    return base;
  }

  /** What the worker needs to know about where its work goes. `repository` says its directory is a git repository of its own. */
  private facts(ticket: Ticket, base: string | undefined, repository: boolean): string[] {
    const repo = this.config.sources.github?.repo;
    const facts = repository
      ? [`Your branch: ${ticket.branch}. Commit and push only to it; a pull request from it is linked to this ticket.`]
      : // Told a branch, a worker goes looking for a repository, and finds whichever one its directory happens to sit inside.
        ['Your working directory is not a git repository, and this ticket has no branch and no pull request. Do the work as files in that directory. Do not run git: a repository above your directory is not yours to change.'];
    if (repo) {
      if (repository) facts.push(`Repository: ${repo}. Open pull requests against ${base ?? 'its default branch'}.`);
      // Under a shared account this is the only way to tell the agent's words from a person's.
      facts.push(`End every pull request body, comment and review you write on GitHub with ${MARKER} on its own line, so stoXastic does not read your words as a person's.`);
    }
    const prs = ticket.prs.map((pr) => `#${pr.number} (${pr.state}) ${pr.url}`);
    if (prs.length) facts.push(`Pull requests for this ticket: ${prs.join(', ')}`);
    if (this.profile) facts.push(...profileFacts(this.profile));
    const setup = this.setups.get(ticket.id);
    if (setup) facts.push(setup);
    facts.push(...noteFacts(live(this.notes.all(), this.state)));
    return facts;
  }

  /** Write queued messages to their threads. A failed write stays queued for the next pass. */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const outgoing of this.state.outbox.filter((item) => !item.sent)) {
        const source = this.sources.find((candidate) => candidate.name === outgoing.source);
        try {
          if (source) await source.reply(outgoing.thread, outgoing.text);
          outgoing.sent = true;
          this.save();
          this.log(source ? `${outgoing.thread} <- ${outgoing.text}` : `${outgoing.thread}: dropped a reply, its source is off`);
        } catch (error) {
          this.log(`${outgoing.thread}: reply failed, will retry: ${message(error)}`);
        }
      }
    } finally {
      this.flushing = false;
    }
  }
}

/**
 * Whether the directory is the top of a git repository of its own. One that
 * only sits inside another repository is not: git there would answer for the
 * repository above, which is not the ticket's.
 */
async function ownRepository(dir: string): Promise<boolean> {
  const out = await run('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree', '--show-prefix']).catch(() => '');
  const [inside, prefix = ''] = out.split('\n');
  return inside === 'true' && prefix === '';
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
