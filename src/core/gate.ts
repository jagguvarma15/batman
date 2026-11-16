import { createHash } from 'node:crypto';
import type { Strength, Trigger } from './model.ts';

/** Who may originate work, per Source, in that Source's own identities. */
export interface Policy {
  version: string;
  allow: Record<string, string[]>;
}

export function makePolicy(allow: Record<string, string[]>): Policy {
  const normalized = Object.fromEntries(
    Object.keys(allow)
      .sort()
      .map((source) => [source, (allow[source] ?? []).map((id) => id.toLowerCase()).sort()]),
  );
  const version = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 8);
  return { version, allow: normalized };
}

export function isAllowed(policy: Policy, source: string, actorId: string): boolean {
  return (policy.allow[source] ?? []).includes(actorId.toLowerCase());
}

export interface Verdict {
  /** Whether this sender's messages may reach the agent at all. */
  admitted: boolean;
  /** Set when the message could start new work. */
  strength: Strength | null;
  reason: string;
}

/**
 * The deterministic gate. It reads only who sent the Trigger and how; the
 * message text is never consulted, so nothing a message says can change who
 * is allowed.
 */
export function gate(trigger: Trigger, policy: Policy): Verdict {
  if (trigger.actor.bot) {
    return { admitted: false, strength: null, reason: 'bots cannot originate work' };
  }
  if (!isAllowed(policy, trigger.source, trigger.actor.id)) {
    return { admitted: false, strength: null, reason: 'sender is not on the allowed list' };
  }
  if (trigger.addressed) {
    return { admitted: true, strength: 'explicit', reason: 'an allowed person addressed the agent' };
  }
  return { admitted: true, strength: 'inferred', reason: 'an allowed person, not addressing the agent' };
}
