import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Activity, Calling } from './executor.ts';

/** The part of a tool's input a person reads first: the command, the file, the pattern. */
const TELLING = ['command', 'file_path', 'pattern', 'path', 'url', 'query', 'description', 'kind', 'prompt', 'summary', 'note'];

/** A tool call's input in one short line, for the trace. */
export function brief(input: unknown): string {
  const fields = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const telling = TELLING.map((name) => fields[name]).find((value) => typeof value === 'string');
  const text = typeof telling === 'string' ? telling : JSON.stringify(input ?? '');
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  tool_use_id?: string;
  is_error?: boolean;
}

/** The most of one message that is kept. A worker's running account is a sentence or two. */
const MOST_SAID = 2000;

/**
 * Follows a session's messages and returns what the session did: what it
 * said, each tool call as it begins, and each as it finishes, with whether it
 * worked and how long it took.
 */
export class Calls {
  private open = new Map<string, Calling & { at: number }>();
  private said = new Set<string>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  read(message: SDKMessage): Activity[] {
    if (message.type !== 'assistant' && message.type !== 'user') return [];
    const content = message.message.content;
    const blocks = (Array.isArray(content) ? content : []) as Block[];
    const by = message.parent_tool_use_id ?? undefined;
    const did: Activity[] = [];
    for (const block of blocks) {
      // A helper's words are for the worker that sent it. Its calls show what it did.
      if (message.type === 'assistant' && block.type === 'text' && !by) {
        const text = block.text?.trim() ?? '';
        // One response arrives in parts, so the same words, or the same call, can be seen more than once.
        const key = `${message.message.id}:${text}`;
        if (!text || this.said.has(key)) continue;
        this.said.add(key);
        did.push({ kind: 'say', text: text.length > MOST_SAID ? `${text.slice(0, MOST_SAID - 1)}…` : text });
      }
      if (block.type === 'tool_use' && block.id && !this.open.has(block.id)) {
        const call = { id: block.id, ...(by && { by }), name: block.name ?? 'unknown', input: brief(block.input) };
        this.open.set(block.id, { ...call, at: this.now() });
        did.push({ kind: 'call', ...call });
      }
      const started = block.type === 'tool_result' && block.tool_use_id ? this.open.get(block.tool_use_id) : undefined;
      if (!started) continue;
      this.open.delete(started.id);
      const { at, ...call } = started;
      did.push({ kind: 'tool', ...call, ok: !block.is_error, ms: this.now() - at });
    }
    return did;
  }
}
