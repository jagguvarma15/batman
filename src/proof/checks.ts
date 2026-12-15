import { ProcessError, run } from '../process.ts';
import { confined, type Confine, type Sandbox } from '../sandbox.ts';

/** How one check command went. */
export interface Checked {
  command: string;
  ok: boolean;
  ms: number;
  /** The end of what it printed, when it failed. */
  output: string;
}

/** Run a shell command in a ticket's directory and return what it printed. Confined when the ticket is. */
export type Exec = (command: string, options?: { timeoutMs?: number; tail?: number; signal?: AbortSignal }) => Promise<string>;

/**
 * How stoXastic runs anything in a worker's directory. The code there is the
 * worker's, so with a sandbox it runs inside the worker's confinement.
 */
export function execIn(dir: string, box: Sandbox | undefined, confine: Confine = confined): Exec {
  // A check that runs `node --test` must judge for itself, even when stoXastic's own tests are what started it.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  return (command, options = {}) => (box ? confine(command, box, { ...options, env }) : run('sh', ['-c', command], { cwd: dir, env, ...options }));
}

/** Run every check, also after one fails, so the worker hears of all of them at once. */
export async function runChecks(commands: string[], exec: Exec, minutes: number, signal?: AbortSignal): Promise<Checked[]> {
  const results: Checked[] = [];
  for (const command of commands) {
    if (signal?.aborted) break;
    const started = Date.now();
    const timeoutMs = minutes * 60_000;
    try {
      // Tests print their failures to either stream.
      await exec(`( ${command} ) 2>&1`, { timeoutMs, tail: 3000, signal });
      results.push({ command, ok: true, ms: Date.now() - started, output: '' });
    } catch (error) {
      const ms = Date.now() - started;
      const late = ms >= timeoutMs ? `It did not finish within ${minutes} minute${minutes === 1 ? '' : 's'}.` : '';
      const output = error instanceof ProcessError ? error.detail : String(error);
      results.push({ command, ok: false, ms, output: [output, late].filter(Boolean).join('\n') || 'It failed without printing anything.' });
    }
  }
  return results;
}

/**
 * Everything in the directory that differs from where the work started, as one
 * unified diff: commits, uncommitted edits and new files. Undefined when the
 * directory is not a git repository of its own, or nothing differs. A
 * directory that only sits inside another repository has no change to show:
 * what differs there is somebody else's work, not the worker's.
 *
 * `base` is the commit the directory started from. `upstream` names the branch
 * the work will be merged into, such as origin/main: when the worker has
 * merged newer commits from it, they are not the worker's change.
 */
export async function changes(exec: Exec, base?: string, upstream?: string): Promise<string | undefined> {
  const start = base && /^[0-9a-f]{7,64}$/.test(base) ? base : 'HEAD';
  const from = upstream && /^[\w./-]+$/.test(upstream) ? `"$(git merge-base HEAD ${upstream} 2>/dev/null || echo ${start})"` : start;
  const command = [
    `git diff --no-color --no-ext-diff ${from}`,
    // New files are not in a diff until they are added, which would change the worker's index.
    `git ls-files --others --exclude-standard -z | xargs -0 -n 1 -I '{}' git diff --no-color --no-ext-diff --no-index -- /dev/null '{}'`,
  ].join('; ');
  // The prefix is the path from the repository's top to here: empty only at the top.
  const own = `git rev-parse --is-inside-work-tree >/dev/null 2>&1 && [ -z "$(git rev-parse --show-prefix 2>/dev/null)" ]`;
  const diff = await exec(`${own} || exit 0; { ${command}; } 2>/dev/null | head -c 2000000; true`).catch(() => '');
  return diff.trim() ? diff : undefined;
}
