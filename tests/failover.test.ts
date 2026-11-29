import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Report } from '../src/core/model.ts';
import type { TurnResult } from '../src/executor/executor.ts';
import { Cooldowns, runWithFailover, type Attempt } from '../src/executor/failover.ts';

const routes = [{ name: 'claude' }, { name: 'openrouter' }, { name: 'ollama' }];
const done = (extra: Partial<TurnResult> = {}): TurnResult => ({ reports: [], finalText: 'done', ...extra });
const report: Report = { kind: 'ready', summary: 'done', at: 'now' };

/** Attempts scripted per provider, recording the order they were tried in. */
function scripted(script: Record<string, Attempt>) {
  const tried: string[] = [];
  const attempt = async (route: { name: string }): Promise<Attempt> => {
    tried.push(route.name);
    return script[route.name] ?? { result: done() };
  };
  return { tried, attempt };
}

test('the first provider that works serves the turn', async () => {
  const { tried, attempt } = scripted({});
  const result = await runWithFailover(routes, attempt, new Cooldowns(300));
  assert.deepEqual(tried, ['claude']);
  assert.equal(result.route, 'claude');
});

test('a provider failure moves the turn to the next provider, and says so', async () => {
  const { tried, attempt } = scripted({ claude: { result: done({ finalText: '', error: 'OAuth session expired' }), failure: 'OAuth session expired' } });
  const log: string[] = [];
  const result = await runWithFailover(routes, attempt, new Cooldowns(300), { log: (line) => log.push(line) });
  assert.deepEqual(tried, ['claude', 'openrouter']);
  assert.equal(result.route, 'openrouter');
  assert.equal(result.error, undefined);
  assert.deepEqual(log, ['claude could not serve the turn (OAuth session expired); trying openrouter']);
});

test('work that failed on its own merits is not tried again elsewhere', async () => {
  const { tried, attempt } = scripted({ claude: { result: done({ finalText: '', error: 'the session ended with error_max_turns' }) } });
  const result = await runWithFailover(routes, attempt, new Cooldowns(300));
  assert.deepEqual(tried, ['claude']);
  assert.equal(result.error, 'the session ended with error_max_turns');
});

test('a turn that already reported is kept, even if its provider then failed', async () => {
  const { tried, attempt } = scripted({ claude: { result: done({ reports: [report], sessionId: 's1' }), failure: 'answered 529' } });
  const result = await runWithFailover(routes, attempt, new Cooldowns(300));
  assert.deepEqual(tried, ['claude']);
  assert.deepEqual(result.reports, [report]);
  assert.equal(result.route, 'claude');
});

test('a provider that failed is passed over until its cooldown ends, then tried again', async () => {
  let now = 0;
  const cooldowns = new Cooldowns(300, () => now);
  const failing = scripted({ claude: { result: done(), failure: 'answered 401' } });
  await runWithFailover(routes, failing.attempt, cooldowns);
  assert.deepEqual(failing.tried, ['claude', 'openrouter']);

  const during = scripted({});
  assert.equal((await runWithFailover(routes, during.attempt, cooldowns)).route, 'openrouter');
  assert.deepEqual(during.tried, ['openrouter']);

  now = 301_000;
  const after = scripted({});
  assert.equal((await runWithFailover(routes, after.attempt, cooldowns)).route, 'claude');
});

test('when every provider fails, the turn fails with each reason and keeps no session', async () => {
  const down = (why: string): Attempt => ({ result: done({ finalText: '', sessionId: 'half-made', error: why }), failure: why });
  const { tried, attempt } = scripted({ claude: down('not logged in'), openrouter: down('answered 402'), ollama: down('could not be reached') });
  const cooldowns = new Cooldowns(300);
  const result = await runWithFailover(routes, attempt, cooldowns);
  assert.deepEqual(tried, ['claude', 'openrouter', 'ollama']);
  assert.equal(result.error, 'no model provider could serve this turn. claude: not logged in; openrouter: answered 402; ollama: could not be reached');
  assert.equal(result.sessionId, undefined);
  assert.equal(result.route, undefined);

  // With all of them resting, the next turn still tries rather than giving up.
  const next = scripted({});
  assert.equal((await runWithFailover(routes, next.attempt, cooldowns)).route, 'claude');
});

test('a single provider reports its own failure plainly', async () => {
  const { attempt } = scripted({ claude: { result: done({ finalText: '' }), failure: 'not logged in' } });
  assert.equal((await runWithFailover([{ name: 'claude' }], attempt, new Cooldowns(300))).error, 'claude: not logged in');
});

test('a stopped turn is not moved to another provider', async () => {
  const abort = new AbortController();
  const tried: string[] = [];
  const attempt = async (route: { name: string }): Promise<Attempt> => {
    tried.push(route.name);
    abort.abort();
    return { result: done({ finalText: '' }), failure: 'aborted' };
  };
  await runWithFailover(routes, attempt, new Cooldowns(300), { signal: abort.signal });
  assert.deepEqual(tried, ['claude']);
});
