import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Trigger } from '../core/model.ts';
import type { Source } from './source.ts';

interface Line {
  id: string;
  thread: string;
  actor: string;
  text: string;
  at: string;
}

/**
 * Requests typed at the command line. `stoxastic ask` appends a line to the inbox
 * file; the running agent reads it. Every message is a direct message.
 */
export class LocalSource implements Source {
  name = 'local';
  interval = 1;
  private inbox: string;
  private replies: string;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    this.inbox = join(stateDir, 'inbox.jsonl');
    this.replies = join(stateDir, 'replies.jsonl');
  }

  /** Called by `stoxastic ask`, usually from another process. Returns the thread it wrote to. */
  ask(text: string, actor: string, thread?: string): string {
    const id = randomUUID().slice(0, 8);
    const line: Line = { id, thread: thread ?? `local/${id}`, actor, text, at: new Date().toISOString() };
    appendFileSync(this.inbox, `${JSON.stringify(line)}\n`);
    return line.thread;
  }

  async poll(cursor: string | undefined): Promise<{ triggers: Trigger[]; cursor: string }> {
    const lines = existsSync(this.inbox) ? readFileSync(this.inbox, 'utf8').split('\n').filter(Boolean) : [];
    const triggers = lines.slice(Number(cursor ?? 0)).map((raw): Trigger => {
      const line = JSON.parse(raw) as Line;
      return {
        id: `local:${line.id}`,
        source: this.name,
        thread: line.thread,
        actor: { id: line.actor, bot: false },
        addressed: 'direct',
        text: line.text,
        at: line.at,
      };
    });
    return { triggers, cursor: String(lines.length) };
  }

  async reply(thread: string, text: string): Promise<void> {
    appendFileSync(this.replies, `${JSON.stringify({ thread, text, at: new Date().toISOString() })}\n`);
  }
}
