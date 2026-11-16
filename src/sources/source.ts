import type { Trigger } from '../core/model.ts';

/**
 * A stream of events and the way to write back to it. A Source translates its
 * own words (comment, message, notification) into Triggers, and drops the
 * agent's own messages before they enter the domain.
 */
export interface Source {
  name: string;
  /** Seconds between polls. */
  interval: number;
  /** Read everything after the cursor. Returning the same Trigger twice is harmless. */
  poll(cursor: string | undefined): Promise<{ triggers: Trigger[]; cursor: string }>;
  reply(thread: string, text: string): Promise<void>;
}
