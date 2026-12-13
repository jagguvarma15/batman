import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ToolCall } from './executor.ts';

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
  tool_use_id?: string;
  is_error?: boolean;
}

/**
 * Follows a session's messages and returns each tool call as it finishes:
 * what was called, with what, whether it worked and how long it took.
 */
export class Calls {
  private open = new Map<string, { name: string; input: string; at: number }>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  read(message: SDKMessage): ToolCall[] {
    if (message.type !== 'assistant' && message.type !== 'user') return [];
    const content = message.message.content;
    const blocks = (Array.isArray(content) ? content : []) as Block[];
    const finished: ToolCall[] = [];
    for (const block of blocks) {
      // One response arrives in parts, so the same call can be seen more than once.
      if (block.type === 'tool_use' && block.id && !this.open.has(block.id)) {
        this.open.set(block.id, { name: block.name ?? 'unknown', input: brief(block.input), at: this.now() });
      }
      const started = block.type === 'tool_result' && block.tool_use_id ? this.open.get(block.tool_use_id) : undefined;
      if (!started || !block.tool_use_id) continue;
      this.open.delete(block.tool_use_id);
      finished.push({ name: started.name, input: started.input, ok: !block.is_error, ms: this.now() - started.at });
    }
    return finished;
  }
}
