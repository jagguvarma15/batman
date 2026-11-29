import type { TurnResult } from './executor.ts';

/** One try at a turn on one model provider. */
export interface Attempt {
  result: TurnResult;
  /** Set when the provider failed, not the work: a refused key, no quota, nobody answering. */
  failure?: string;
}

/** Providers that just failed are passed over for a while, so each turn does not wait on a dead one. */
export class Cooldowns {
  private until = new Map<string, number>();
  private seconds: number;
  private now: () => number;

  constructor(seconds: number, now: () => number = Date.now) {
    this.seconds = seconds;
    this.now = now;
  }

  rest(name: string): void {
    this.until.set(name, this.now() + this.seconds * 1000);
  }

  clear(name: string): void {
    this.until.delete(name);
  }

  resting(name: string): boolean {
    return (this.until.get(name) ?? 0) > this.now();
  }
}

/**
 * Run a turn on the first provider that can serve it. The next provider is
 * tried only when the provider itself failed and the worker had reported
 * nothing: work that failed on its own merits would fail anywhere, and a
 * report already made must not be made twice.
 */
export async function runWithFailover<Route extends { name: string }>(
  routes: Route[],
  attempt: (route: Route) => Promise<Attempt>,
  cooldowns: Cooldowns,
  options: { signal?: AbortSignal; log?: (line: string) => void } = {},
): Promise<TurnResult> {
  const rested = routes.filter((route) => !cooldowns.resting(route.name));
  // With every provider resting, trying them beats giving up.
  const order = rested.length ? rested : routes;
  const failures: string[] = [];
  let last: TurnResult = { reports: [], finalText: '' };

  for (const [index, route] of order.entries()) {
    if (options.signal?.aborted) break;
    const { result, failure } = await attempt(route);
    if (!failure) {
      cooldowns.clear(route.name);
      return { ...result, route: route.name };
    }
    cooldowns.rest(route.name);
    failures.push(`${route.name}: ${failure}`);
    last = result;
    if (result.reports.length > 0) return { ...result, route: route.name };
    const next = order[index + 1];
    options.log?.(`${route.name} could not serve the turn (${failure})${next ? `; trying ${next.name}` : ''}`);
  }

  const error = failures.length > 1 ? `no model provider could serve this turn. ${failures.join('; ')}` : (failures[0] ?? 'no model provider is configured');
  // No session and no route: the ticket keeps the session it had, on the provider it had it on.
  return { reports: last.reports, finalText: last.finalText, error };
}
