import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Usage } from '../core/model.ts';

/** What one model response says it used. A later count fills in or corrects an earlier one. */
interface Counts {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  output_tokens?: number | null;
}

/**
 * Counts a turn's tokens while it runs, from the session's streaming events.
 * The session's own total only arrives when a turn ends, which is too late for
 * a limit and never comes for a turn that is cut short.
 */
export class Meter {
  private responses = new Map<string, Counts>();
  /** The response each stream is on: the worker's own, and one per subagent. */
  private current = new Map<string, string>();

  /**
   * Take in one message from the session. Returns true when a response's count
   * became final, which is when a limit should look: some providers open with
   * an estimate of what they were sent and correct it at the end.
   */
  read(message: SDKMessage): boolean {
    if (message.type === 'stream_event') {
      const { event } = message;
      const stream = message.parent_tool_use_id ?? '';
      if (event.type === 'message_start') {
        // What the model was sent is counted from the start, so a response cut short is still charged for it.
        this.current.set(stream, event.message.id);
        this.responses.set(event.message.id, event.message.usage);
        return false;
      }
      const id = this.current.get(stream);
      if (event.type !== 'message_delta' || !id) return false;
      // What it wrote is known when it finishes. A count the provider leaves out then keeps its earlier value.
      const reported = Object.fromEntries(Object.entries(event.usage).filter(([, count]) => typeof count === 'number'));
      this.responses.set(id, { ...this.responses.get(id), ...reported });
      return true;
    }
    // A response that never streamed still carries a count, though not always its final one.
    if (message.type === 'assistant' && !this.responses.has(message.message.id)) {
      this.responses.set(message.message.id, message.message.usage);
      return true;
    }
    return false;
  }

  total(): Usage {
    const usage = { input: 0, output: 0 };
    for (const counts of this.responses.values()) {
      usage.input += (counts.input_tokens ?? 0) + (counts.cache_read_input_tokens ?? 0) + (counts.cache_creation_input_tokens ?? 0);
      usage.output += counts.output_tokens ?? 0;
    }
    return usage;
  }
}
