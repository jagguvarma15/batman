import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Report } from '../core/model.ts';
import { describe, upstreamOf, workerEnv, type Route } from '../providers.ts';
import { Router, type Failure } from '../router/server.ts';
import { sessionSettings, type Sandbox } from '../sandbox.ts';
import { Calls } from './calls.ts';
import { guardHooks } from './guards.ts';
import { offered, type Effort, type Seat } from './roles.ts';
import { turnPrompt, type Consult, type Consulted, type Executor, type Probe, type Turn, type TurnResult } from './executor.ts';
import { Cooldowns, runWithFailover, type Attempt } from './failover.ts';
import { Meter } from './meter.ts';

export interface ClaudeOptions {
  /** The model providers to use, in order of preference. */
  routes: Route[];
  /** Every variable that holds a provider key. None reaches a worker. */
  secrets: string[];
  allowedTools: string[];
  disallowedTools: string[];
  cooldownSeconds: number;
  /** How hard the worker's model should think. */
  effort?: Effort;
  /** Where the sessions that are not a ticket's work run. Without one, they run where the work does. */
  seats?: Partial<Record<Consult['role'], Seat>>;
  /** What work in a ticket's directory is confined to. Without it a worker runs commands as the user, unconfined. */
  sandbox?: (dir: string) => Sandbox | undefined;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

/** What the worker process holds to reach its model. Its shell commands are run without these. */
const withheld = (route: Route, secrets: string[]) => [...new Set([...secrets, ...route.keep, 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'])];

/** What a consulted session may use: it reads, and nothing else. */
const READ_ONLY = ['Read', 'Glob', 'Grep'];

const REPORT_TOOL = 'mcp__stoxastic__report';
const REMEMBER_TOOL = 'mcp__stoxastic__remember';
/** The most lessons one turn may record. */
const MOST_NOTES = 5;
const READY_TOOL = 'mcp__stoxastic__ready';

/** What Claude Code says when its own provider, rather than the work, is the problem. */
const NATIVE_FAILURE =
  /Failed to authenticate|OAuth|Invalid API key|not logged in|\/login|credit balance|quota|rate limit|overloaded|API Error: (401|403|429|5\d\d)|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|credentials/i;

/** How a worker reaches one provider for one turn. */
interface Line {
  env: Record<string, string | undefined>;
  failure(): Failure | undefined;
  onFatal(listener: () => void): void;
  close(): void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One Claude Agent SDK session per Ticket, resumed across turns. The worker
 * tells the host where the work stands through the `report` tool; the host,
 * not the worker, decides what reaches the person who asked.
 *
 * The model behind the session is whichever configured provider can serve the
 * turn. Providers other than Claude Code's own are reached through the model
 * router, so their keys never enter the worker's environment.
 */
export class ClaudeExecutor implements Executor {
  private options: ClaudeOptions;
  private instructions: string;
  private explorer: string;
  private router = new Router();
  private cooldowns: Cooldowns;

  constructor(options: ClaudeOptions) {
    this.options = options;
    this.cooldowns = new Cooldowns(options.cooldownSeconds);
    this.instructions = readFileSync(join(import.meta.dirname, '../../prompts/worker.md'), 'utf8');
    this.explorer = readFileSync(join(import.meta.dirname, '../../prompts/explorer.md'), 'utf8');
  }

  async close(): Promise<void> {
    await this.router.close();
  }

  private async open(route: Route): Promise<Line> {
    const env = this.options.env ?? process.env;
    if (route.dialect === 'native') {
      return { env: workerEnv(route, env, this.options.secrets), failure: () => undefined, onFatal: () => {}, close: () => {} };
    }
    const grant = await this.router.grant(upstreamOf(route));
    return { env: workerEnv(route, env, this.options.secrets, grant), failure: grant.failure, onFatal: grant.onFatal, close: grant.revoke };
  }

  /** What to tell a person whose provider did not work. */
  private fix(route: Route, failure?: Failure): string {
    if (route.name === 'claude') return 'Log Claude Code in with: claude auth login (or set ANTHROPIC_API_KEY).';
    if (failure?.kind === 'unreachable') return route.serve ? `Start it with: sh ${route.serve}` : 'Check the address and that the server is running.';
    if (failure?.kind === 'auth') return `Check ${route.keyEnv ?? 'its credentials'} in .env.`;
    if (failure?.kind === 'rejected') return `Check that the model name is one it serves${route.docs ? `: ${route.docs}` : '.'}`;
    return route.docs ? `See ${route.docs}` : '';
  }

  /** Every place a session may run, each once. */
  private everywhere(): Route[] {
    const all = [...this.options.routes, ...(this.options.seats?.review?.routes ?? []), ...(this.options.seats?.survey?.routes ?? [])];
    return all.filter((route, index) => all.findIndex((other) => other.name === route.name && other.model === route.model) === index);
  }

  probes(): Probe[] {
    const routes = this.everywhere();
    // A provider used with two models is named with each.
    const label = (route: Route) => (routes.filter((other) => other.name === route.name).length > 1 ? `${route.name} · ${route.model}` : route.name);
    return routes.map((route) => ({ name: `Model (${label(route)})`, run: () => this.probe(route) }));
  }

  /**
   * Prove a provider can do the job: one real request in which the model must
   * call a tool. Only a request catches an expired login, and a model that
   * cannot call tools cannot work a ticket.
   */
  private async probe(route: Route): Promise<string> {
    try {
      const detail = await this.ready(route);
      this.cooldowns.clear(route.name);
      return detail;
    } catch (error) {
      // A provider that failed its check is passed over at the start, not waited on by the first ticket.
      this.cooldowns.rest(route.name);
      throw error;
    }
  }

  private async ready(route: Route): Promise<string> {
    if (route.missing.length) throw new Error(`not set: ${route.missing.join(', ')}. Put keys in .env; .env.example lists them.`);
    let called = false;
    const ready = tool('ready', 'Confirm that you can call tools.', { ok: z.boolean().describe('Always true.') }, async () => {
      called = true;
      return { content: [{ type: 'text', text: 'Ready.' }] };
    });
    const line = await this.open(route);
    const abortController = new AbortController();
    line.onFatal(() => abortController.abort());
    // A local model may first have to be loaded into memory.
    const timer = setTimeout(() => abortController.abort(), 180_000);
    let error: string | undefined;
    try {
      const stream = query({
        prompt: 'Call the ready tool with ok set to true. Then reply with the single word: ready.',
        options: {
          model: route.model,
          tools: [],
          mcpServers: { stoxastic: createSdkMcpServer({ name: 'stoxastic', tools: [ready] }) },
          allowedTools: [READY_TOOL],
          maxTurns: 3,
          settingSources: [],
          persistSession: false,
          permissionMode: 'dontAsk',
          env: line.env,
          abortController,
        },
      });
      for await (const message of stream) {
        if (message.type !== 'result') continue;
        if (message.subtype === 'success' && message.is_error) error = message.result;
        else if (message.subtype !== 'success' && message.subtype !== 'error_max_turns') error = `the request ended with ${message.subtype}`;
      }
    } catch (thrown) {
      // When the session already said what went wrong, that is the clearer account.
      error ??= reason(thrown);
    } finally {
      clearTimeout(timer);
      line.close();
    }
    if (called) return describe(route);
    const failure = line.failure();
    const why = failure?.detail ?? error;
    if (why) throw new Error(`${why.replace(/\.$/, '')}. ${this.fix(route, failure)}`.trim());
    throw new Error(`${describe(route)} answered but did not call a tool. stoXastic needs a model that can call tools; choose another model.`);
  }

  async run(turn: Turn): Promise<TurnResult> {
    // A ticket stays on the provider its session lives on while that provider works: moving loses the session's memory.
    const held = turn.ticket.sessionId ? (turn.ticket.sessionRoute ?? 'claude') : undefined;
    const routes = [...this.options.routes].sort((a, b) => Number(b.name === held) - Number(a.name === held));
    return runWithFailover(routes, (route) => this.attempt(turn, route, route.name === held), this.cooldowns, {
      signal: turn.signal,
      log: (line) => this.options.log?.(`${turn.ticket.id}: ${line}`),
    });
  }

  /**
   * Put a question to a fresh session that can read the directory and change
   * nothing: it has no shell and no tool that writes. It answers through the
   * one tool the job names.
   */
  async consult(job: Consult): Promise<Consulted> {
    let answer: unknown;
    const seat = this.options.seats?.[job.role] ?? { routes: this.options.routes, effort: this.options.effort };
    const result = await runWithFailover(
      seat.routes,
      async (route) => {
        const tried = await this.ask(job, route, seat.effort);
        if (tried.answer !== undefined) answer = tried.answer;
        return tried.attempt;
      },
      this.cooldowns,
      { signal: job.signal, log: (line) => this.options.log?.(`${job.answer.name}: ${line}`) },
    );
    return { answer, error: result.error, route: result.route, model: result.model, usage: result.usage };
  }

  /** One try at a consultation on one provider. */
  private async ask(job: Consult, route: Route, effort?: Effort): Promise<{ attempt: Attempt; answer?: unknown }> {
    if (route.missing.length) return { attempt: { result: { reports: [], finalText: '' }, failure: `not set: ${route.missing.join(', ')}` } };
    let answer: unknown;
    const respond = tool(job.answer.name, job.answer.description, job.answer.shape, async (args) => {
      answer ??= args;
      return { content: [{ type: 'text', text: 'Recorded. End your turn now.' }] };
    });
    const line = await this.open(route);
    const box = this.options.sandbox?.(job.dir);
    const abortController = new AbortController();
    job.signal.addEventListener('abort', () => abortController.abort(), { once: true });
    line.onFatal(() => abortController.abort());

    let error: string | undefined;
    let usage: TurnResult['usage'];
    const meter = new Meter();
    const calls = new Calls();
    try {
      const stream = query({
        prompt: job.prompt,
        options: {
          cwd: job.dir,
          model: route.model,
          systemPrompt: job.instructions,
          ...(effort && { effort }),
          // Nothing that writes or runs: the session can only read and answer.
          tools: READ_ONLY,
          mcpServers: { stoxastic: createSdkMcpServer({ name: 'stoxastic', tools: [respond] }) },
          allowedTools: [...READ_ONLY, `mcp__stoxastic__${job.answer.name}`],
          permissionMode: 'dontAsk',
          settingSources: [],
          persistSession: false,
          includePartialMessages: true,
          ...(box && { sandbox: sessionSettings(box, withheld(route, this.options.secrets)), hooks: guardHooks(box) }),
          env: { ...line.env, ...box?.env },
          abortController,
        },
      });
      for await (const message of stream) {
        if (meter.read(message)) job.spent?.(meter.total());
        for (const activity of calls.read(message)) job.did?.(activity);
        if (message.type !== 'result') continue;
        const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = message.usage;
        usage = { input: input_tokens + cache_read_input_tokens + cache_creation_input_tokens, output: output_tokens };
        if (message.subtype !== 'success') error = `the session ended with ${message.subtype}`;
        else if (message.is_error) error = message.result;
      }
    } catch (thrown) {
      error ??= reason(thrown);
    } finally {
      line.close();
    }

    const counted = meter.total();
    if (!usage && counted.input + counted.output > 0) usage = counted;
    // An answer given is an answer, whatever became of the session afterwards.
    const result: TurnResult = { reports: [], finalText: '', error: answer === undefined ? error : undefined, usage, model: route.model };
    if (answer !== undefined || job.signal.aborted || error === undefined) return { attempt: { result }, answer };
    const routed = line.failure();
    if (routed) return { attempt: { result: { ...result, error: routed.detail }, failure: `${routed.detail}. ${this.fix(route, routed)}`.trim() } };
    if (route.dialect === 'native' && NATIVE_FAILURE.test(error)) return { attempt: { result, failure: `${error.replace(/\.$/, '')}. ${this.fix(route)}`.trim() } };
    return { attempt: { result } };
  }

  /** One try at the turn on one provider. `resume` continues the ticket's session, which lives on this provider. */
  private async attempt(turn: Turn, route: Route, resume: boolean): Promise<Attempt> {
    const reports: Report[] = [];
    if (route.missing.length) return { result: { reports, finalText: '' }, failure: `not set: ${route.missing.join(', ')}` };

    const report = tool(
      'report',
      'Tell the host where this ticket stands. Call it before ending every turn. Only ready, blocked, failed and a question reach the person who asked.',
      {
        kind: z
          .enum(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'])
          .describe(
            'progress: internal note, work continues. waiting: paused for a person or an event; give a question if you need an answer. ready: the result is complete, checked and reviewable. blocked: cannot proceed until a person acts. failed: the work could not be done. dropped: nothing for a person to do.',
          ),
        summary: z.string().describe('What a person needs to know, in one to three plain sentences. No internal jargon.'),
        question: z.string().optional().describe('One concrete question a person must answer. Ask at most one.'),
        url: z.string().optional().describe('Where the result can be reviewed, such as a pull request URL. Omit if there is none.'),
      },
      async (args) => {
        reports.push({ ...args, at: new Date().toISOString() });
        return { content: [{ type: 'text', text: 'Recorded.' }] };
      },
    );

    const notes: string[] = [];
    const remember = tool(
      'remember',
      'Record one lesson about this repository that would have saved you time, for whoever works here next. Not about this ticket. It is used only after a person has merged the work it came from.',
      { note: z.string().describe('One or two sentences, true of the repository whatever the task: how something is built or tested, a trap, a convention that is not written down.') },
      async (args) => {
        if (notes.length < MOST_NOTES) notes.push(args.note.slice(0, 400));
        return { content: [{ type: 'text', text: notes.length < MOST_NOTES ? 'Noted.' : 'Noted. That is the most one turn may record.' }] };
      },
    );
    const allowed = this.options.allowedTools;
    // The worker hands its searching to a reader on the provider's small model, and keeps its own context for the work.
    const explore = allowed.includes('Agent')
      ? { explore: { description: 'Finds things out in the repository: where something is, how something works, what uses what. Give it a question; it reads and searches, and replies with conclusions and the places that prove them.', prompt: this.explorer, tools: READ_ONLY, model: 'haiku' } }
      : undefined;

    const line = await this.open(route);
    const box = this.options.sandbox?.(turn.dir);
    const abortController = new AbortController();
    turn.signal.addEventListener('abort', () => abortController.abort(), { once: true });
    // A refused key or a server nobody runs will not get better by retrying; end the try now and move on.
    line.onFatal(() => abortController.abort());

    let sessionId = resume ? turn.ticket.sessionId : undefined;
    let finalText = '';
    let error: string | undefined;
    let usage: TurnResult['usage'];
    const meter = new Meter();
    const calls = new Calls();
    try {
      const stream = query({
        // A session new to this provider has seen nothing, so it gets the whole history.
        prompt: turnPrompt(resume ? turn : { ...turn, inputs: turn.ticket.inputs }),
        options: {
          cwd: turn.dir,
          model: route.model,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: this.instructions },
          ...(this.options.effort && { effort: this.options.effort }),
          // Only what it may use is offered. A tool offered and then denied costs tokens on every request.
          tools: offered(allowed),
          ...(explore && { agents: explore }),
          mcpServers: { stoxastic: createSdkMcpServer({ name: 'stoxastic', tools: [report, remember] }) },
          allowedTools: [...allowed, REPORT_TOOL, REMEMBER_TOOL],
          disallowedTools: this.options.disallowedTools,
          // Nobody is at a keyboard: a tool that is not on the list is denied, never asked about.
          permissionMode: 'dontAsk',
          // The operator's and the repository's own Claude settings do not configure workers.
          settingSources: [],
          resume: sessionId,
          // Streaming events carry each response's token count as it happens, which the limits need.
          includePartialMessages: true,
          // The shell is confined by the operating system, the file tools by the guard.
          ...(box && { sandbox: sessionSettings(box, withheld(route, this.options.secrets)), hooks: guardHooks(box) }),
          env: { ...line.env, ...box?.env },
          abortController,
        },
      });
      for await (const message of stream) {
        if ('session_id' in message && message.session_id) sessionId = message.session_id;
        if (meter.read(message)) turn.spent?.(meter.total());
        for (const activity of calls.read(message)) turn.did?.(activity);
        if (message.type !== 'result') continue;
        const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = message.usage;
        usage = { input: input_tokens + cache_read_input_tokens + cache_creation_input_tokens, output: output_tokens };
        if (message.subtype !== 'success') error = `the session ended with ${message.subtype}`;
        else if (message.is_error) error = message.result;
        else finalText = message.result;
      }
    } catch (thrown) {
      // When the session already said what went wrong, that is the clearer account.
      error ??= reason(thrown);
    } finally {
      line.close();
    }

    // A turn that was cut short has no final count, so it is charged what its responses reported.
    const counted = meter.total();
    if (!usage && counted.input + counted.output > 0) usage = counted;
    const result: TurnResult = { sessionId, reports, finalText, error, usage, model: route.model, ...(notes.length > 0 && { notes }) };
    // Stopped from outside: neither the provider nor the work failed.
    if (turn.signal.aborted || error === undefined) return { result };
    const routed = line.failure();
    if (routed) return { result: { ...result, error: routed.detail }, failure: `${routed.detail}. ${this.fix(route, routed)}`.trim() };
    if (route.dialect === 'native' && NATIVE_FAILURE.test(error)) return { result, failure: `${error.replace(/\.$/, '')}. ${this.fix(route)}`.trim() };
    return { result };
  }
}
