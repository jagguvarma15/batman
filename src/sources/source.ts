import type { PullRequest, Trigger } from '../core/model.ts';

export interface Poll {
  triggers: Trigger[];
  cursor: string;
  /** Pull requests opened from the agent's branches, for linking to their tickets. */
  pullRequests?: Array<PullRequest & { branch: string }>;
}

/**
 * A stream of events and the way to write back to it. A Source translates its
 * own words (comment, message, notification) into Triggers, and drops the
 * agent's own messages before they enter the domain.
 */
export interface Source {
  name: string;
  /** Seconds between polls. */
  interval: number;
  /**
   * Read everything after the cursor. Returning the same Trigger twice is
   * harmless. `follow` names the threads that live work follows, whose
   * state (such as CI) the Source should also check.
   */
  poll(cursor: string | undefined, follow: string[]): Promise<Poll>;
  reply(thread: string, text: string): Promise<void>;
}
