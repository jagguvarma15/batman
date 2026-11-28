import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Report } from '../core/model.ts';
import { turnPrompt, type Executor, type Turn, type TurnResult } from './executor.ts';

export interface ClaudeOptions {
  model: string;
  allowedTools: string[];
  disallowedTools: string[];
}

const REPORT_TOOL = 'mcp__batman__report';

/**
 * One Claude Agent SDK session per Ticket, resumed across turns. The worker
 * tells the host where the work stands through the `report` tool; the host,
 * not the worker, decides what reaches the person who asked.
 */
export class ClaudeExecutor implements Executor {
  private options: ClaudeOptions;
  private instructions: string;

  constructor(options: ClaudeOptions) {
    this.options = options;
    this.instructions = readFileSync(join(import.meta.dirname, '../../prompts/worker.md'), 'utf8');
  }

  /**
   * One tiny real request. Only a request catches an expired login: the
   * stored credentials look fine until the API refuses them.
   */
  async check(): Promise<string> {
    const fix = 'Log Claude Code in with: claude auth login (or set ANTHROPIC_API_KEY).';
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), 60_000);
    try {
      const stream = query({
        prompt: 'Reply with OK.',
        options: {
          model: this.options.model,
          tools: [],
          maxTurns: 1,
          settingSources: [],
          persistSession: false,
          permissionMode: 'dontAsk',
          abortController,
        },
      });
      for await (const message of stream) {
        if (message.type !== 'result') continue;
        if (message.subtype === 'success' && !message.is_error) return this.options.model;
        throw new Error(message.subtype === 'success' ? message.result : `the request ended with ${message.subtype}`);
      }
      throw new Error('the request ended without a result');
    } catch (error) {
      const reason = abortController.signal.aborted ? 'no answer within a minute' : error instanceof Error ? error.message : String(error);
      throw new Error(`${reason}. ${fix}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async run(turn: Turn): Promise<TurnResult> {
    const reports: Report[] = [];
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

    const abortController = new AbortController();
    turn.signal.addEventListener('abort', () => abortController.abort(), { once: true });

    let sessionId = turn.ticket.sessionId;
    let finalText = '';
    let error: string | undefined;
    const stream = query({
      prompt: turnPrompt(turn),
      options: {
        cwd: turn.dir,
        model: this.options.model,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: this.instructions },
        mcpServers: { batman: createSdkMcpServer({ name: 'batman', tools: [report] }) },
        allowedTools: [...this.options.allowedTools, REPORT_TOOL],
        disallowedTools: this.options.disallowedTools,
        // Nobody is at a keyboard: a tool that is not on the list is denied, never asked about.
        permissionMode: 'dontAsk',
        // The operator's and the repository's own Claude settings do not configure workers.
        settingSources: [],
        resume: turn.ticket.sessionId,
        abortController,
      },
    });
    for await (const message of stream) {
      if ('session_id' in message && message.session_id) sessionId = message.session_id;
      if (message.type !== 'result') continue;
      if (message.subtype === 'success') finalText = message.result;
      else error = `the session ended with ${message.subtype}`;
    }
    return { sessionId, reports, finalText, error };
  }
}
