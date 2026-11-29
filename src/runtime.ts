import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.ts';
import { applyReport, intake, linkPullRequests, pending, recover, stopTicket } from './core/engine.ts';
import { makePolicy, type Policy } from './core/gate.ts';
import { openPullRequests, type State, type Ticket } from './core/model.ts';
import { ProcessError, run } from './process.ts';
import type { Executor, TurnResult } from './executor/executor.ts';
import { MARKER } from './sources/github.ts';
import type { Source } from './sources/source.ts';
import { loadState, saveState } from './store.ts';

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
}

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
  private active = new Map<string, { done: Promise<void>; abort: AbortController }>();
  private polledAt = new Map<string, number>();
  private flushing = false;
  private stopping = false;

  constructor(options: RuntimeOptions) {
    this.config = options.config;
    this.sources = options.sources;
    this.executor = options.executor;
    this.log = options.log ?? (() => {});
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
    for (const ticket of pending(this.state)) {
      if (this.active.size >= this.config.concurrency) break;
      const abort = new AbortController();
      this.active.set(ticket.id, { abort, done: this.work(ticket, abort.signal) });
    }
    await this.flush();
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

  private async work(ticket: Ticket, signal: AbortSignal): Promise<void> {
    // A session that never started has seen nothing, so it gets the whole history.
    const inputs = ticket.sessionId ? ticket.inputs.filter((input) => !input.delivered) : [...ticket.inputs];
    for (const input of ticket.inputs) input.delivered = true;
    ticket.running = true;
    this.save();
    this.log(`${ticket.id}: turn started (${ticket.title})`);

    let result: TurnResult;
    try {
      const { dir, base } = await this.prepare(ticket);
      result = await this.executor.run({ ticket, inputs, dir, signal, facts: this.facts(ticket, base) });
    } catch (error) {
      result = { reports: [], finalText: '', error: message(error) };
    }

    this.active.delete(ticket.id);
    // Shutting down: leave the ticket marked running so the next start recovers it.
    if (this.stopping) return;

    ticket.running = false;
    if (result.sessionId) {
      ticket.sessionId = result.sessionId;
      ticket.sessionRoute = result.route;
    }
    if (result.usage) {
      ticket.usage = { input: (ticket.usage?.input ?? 0) + result.usage.input, output: (ticket.usage?.output ?? 0) + result.usage.output };
    }
    for (const report of result.reports) applyReport(this.state, ticket.id, report);
    if (!result.reports.some((report) => report.kind !== 'progress')) {
      const said = result.finalText ? ` Its last words: ${result.finalText.slice(0, 500)}` : '';
      const summary = result.error ?? `the worker ended its turn without reporting.${said}`;
      applyReport(this.state, ticket.id, { kind: 'failed', summary, at: new Date().toISOString() });
    }
    this.save();
    this.log(`${ticket.id}: turn ended (${ticket.reports.at(-1)?.kind ?? 'no report'})${result.route ? ` on ${result.route}` : ''}`);
    await this.flush();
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
      const env = { ...process.env, BATMAN_DIR: dir, BATMAN_NAME: ticket.name, BATMAN_TICKET: ticket.id, BATMAN_BRANCH: ticket.branch };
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
    return { dir, base };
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

  /** What the worker needs to know about where its work goes. */
  private facts(ticket: Ticket, base?: string): string[] {
    const repo = this.config.sources.github?.repo;
    const facts = [`Your branch: ${ticket.branch}. Commit and push only to it; a pull request from it is linked to this ticket.`];
    if (repo) {
      facts.push(`Repository: ${repo}. Open pull requests against ${base ?? 'its default branch'}.`);
      // Under a shared account this is the only way to tell the agent's words from a person's.
      facts.push(`End every pull request body, comment and review you write on GitHub with ${MARKER} on its own line, so batman does not read your words as a person's.`);
    }
    const prs = ticket.prs.map((pr) => `#${pr.number} (${pr.state}) ${pr.url}`);
    if (prs.length) facts.push(`Pull requests for this ticket: ${prs.join(', ')}`);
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

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
