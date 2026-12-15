import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './config.ts';
import type { Executor } from './executor/executor.ts';
import { ProcessError, run } from './process.ts';
import { confined, type Confine, type Sandbox } from './sandbox.ts';

/** One thing stoXastic needs before it starts. `run` resolves with a short detail, or rejects with the fix. */
export interface Check {
  name: string;
  run(): Promise<string>;
  /** Checks that share a group are alternatives: the group passes when any one of them does. */
  group?: string;
}

export type Runner = typeof run;

/**
 * Run every check at once, so one failure never hides another, and describe
 * each in one line. A check on its own must pass; of the checks in a group,
 * such as the model providers, one is enough.
 */
export async function preflight(checks: Check[]): Promise<{ ok: boolean; lines: string[] }> {
  const results = await Promise.allSettled(checks.map((check) => check.run()));
  const lines = results.map((result, index) => {
    const name = checks[index]?.name;
    if (result.status === 'fulfilled') return `✓ ${name}${result.value ? `: ${result.value}` : ''}`;
    return `✗ ${name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`;
  });
  const passed = (index: number) => results[index]?.status === 'fulfilled';
  const ok = checks.every((check, index) => (check.group ? checks.some((other, at) => other.group === check.group && passed(at)) : passed(index)));
  return { ok, lines };
}

/** The owner/name a git remote URL points at, from https, ssh and scp-style URLs alike. */
export function repoOf(url: string): string | null {
  const match = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

const detail = (error: unknown) => (error instanceof ProcessError ? error.detail : error instanceof Error ? error.message : String(error));

/**
 * Prove the sandbox confines on this machine, rather than trust that it does:
 * a command inside it must be able to write its own directory, and must fail
 * to read or write next to it.
 */
export async function sandboxProbe(confine: Confine = confined): Promise<string> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stoxastic-probe-')));
  const dir = join(root, 'ticket');
  const closed = join(root, 'closed');
  mkdirSync(dir);
  mkdirSync(closed);
  writeFileSync(join(closed, 'secret'), 'not for workers');
  const box: Sandbox = { dir, writable: [dir], locked: [], unreadable: [closed], readable: [], hosts: [], trust: false, env: {} };
  const tries = (command: string) => confine(command, box, { timeoutMs: 30_000 }).then((out) => out.trim(), () => undefined);
  try {
    const wrote = await confine('echo confined > probe && cat probe', box, { timeoutMs: 30_000 }).catch((error) => {
      throw new Error(`the sandbox could not run a command: ${detail(error)}. On Linux it needs bubblewrap, socat and ripgrep. To run workers unconfined instead, set sandbox.enabled to false.`);
    });
    if (wrote.trim() !== 'confined') throw new Error('a sandboxed command could not write its own directory.');
    if ((await tries('cat ../closed/secret')) !== undefined) throw new Error('a sandboxed command read a file it must not. Do not run stoXastic here until this is understood.');
    if ((await tries('echo x > ../closed/written')) !== undefined || existsSync(join(closed, 'written'))) throw new Error('a sandboxed command wrote outside its directory. Do not run stoXastic here until this is understood.');
    return 'commands are confined to each ticket\'s directory';
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The checks this configuration needs. */
export function checksFor(config: Config, executor: Executor, runner: Runner = run, confine: Confine = confined): Check[] {
  // One working model provider is enough to start; the others are passed over until they recover.
  const checks: Check[] = (executor.probes?.() ?? []).map((probe) => ({ ...probe, group: 'model' }));
  if (config.sandbox.enabled) checks.push({ name: 'Sandbox', run: () => sandboxProbe(confine) });

  const github = config.sources.github;
  if (github) {
    const { repo } = github;
    checks.push({
      name: 'GitHub',
      async run() {
        const gh = (...args: string[]) => runner('gh', args, { timeoutMs: 30_000 });
        try {
          const [push, login] = await Promise.all([gh('api', `repos/${repo}`, '--jq', '.permissions.push'), gh('api', 'user', '--jq', '.login')]);
          if (push.trim() !== 'true') throw new Error(`The gh account ${login.trim()} cannot push to ${repo}.`);
          return `${repo} as ${login.trim()}`;
        } catch (error) {
          const text = detail(error);
          if (/auth login|not logged in/i.test(text)) throw new Error('gh is not logged in. Log it in with: gh auth login');
          if (/HTTP 404|Not Found/i.test(text)) throw new Error(`${repo} is not visible to the gh account. Check the repo name, or log gh in as an account that can see it.`);
          throw new Error(text);
        }
      },
    });

    const checkout = github.checkout;
    // A prepare command replaces the worktree, so the checkout is not used then.
    if (checkout && !config.executor.prepare) {
      checks.push({
        name: 'Checkout',
        async run() {
          const git = (...args: string[]) => runner('git', ['-C', checkout, ...args], { timeoutMs: 30_000 });
          const url = await git('remote', 'get-url', 'origin').catch((error) => {
            throw new Error(`${checkout} is not a git clone with an origin remote: ${detail(error)}`);
          });
          const points = repoOf(url);
          if (points?.toLowerCase() !== repo.toLowerCase()) {
            throw new Error(`${checkout} is a clone of ${points ?? url.trim()}, not ${repo}.`);
          }
          const head = await git('rev-parse', '--abbrev-ref', 'origin/HEAD').catch(() => {
            throw new Error(`cannot tell the default branch of ${checkout}; run: git -C ${checkout} remote set-head origin --auto`);
          });
          return `${checkout} (default branch ${head.trim().replace(/^origin\//, '')})`;
        },
      });
    }
  }
  return checks;
}
