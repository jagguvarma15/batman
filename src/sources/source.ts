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
  /**
   * Mark the work on a branch as ready for people to review, such as taking a
   * pull request out of draft. Only the host calls this, once the work is
   * proven. Resolves with false when the branch has nothing to mark.
   */
  promote?(branch: string): Promise<boolean>;
}
