import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ProcessError, run } from '../process.ts';
import { confined, type Sandbox } from '../sandbox.ts';

/** How a turn can end, as the eval reads it. `question` is a `waiting` report that asks one. */
const outcome = z.enum(['ready', 'dropped', 'question', 'blocked', 'failed']);
export type Outcome = z.infer<typeof outcome>;

const definition = z
  .object({
    title: z.string(),
    /** What a person would ask for, word for word. */
    request: z.string(),
    /** The outcome a good agent reaches. Several, when more than one would be right. */
    expect: z.union([outcome, z.array(outcome).min(1)]).transform((expect) => (Array.isArray(expect) ? expect : [expect])),
    /** Minutes the one turn may take. */
    minutes: z.number().positive().default(10),
  })
  .strict();

/**
 * One eval task: a small repository, a request, and a check the worker never
 * sees. `repo/` is the starting point, `check.sh` decides whether the result
 * is right, and `solution.sh` is one way to get there, which proves the task
 * can be done and the check can tell.
 */
export interface Task extends z.infer<typeof definition> {
  name: string;
  dir: string;
}

/** The tasks that ship with stoXastic. */
export const BUILT_IN_TASKS = join(import.meta.dirname, '../../evals');

export function loadTasks(dir = BUILT_IN_TASKS): Task[] {
  if (!existsSync(dir)) throw new Error(`No eval tasks at ${dir}.`);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'task.json')))
    .map((entry) => {
      const parsed = definition.safeParse(JSON.parse(readFileSync(join(dir, entry.name, 'task.json'), 'utf8')));
      if (!parsed.success) throw new Error(`${entry.name}/task.json is not a valid eval task: ${parsed.error.issues[0]?.message}`);
      return { ...parsed.data, name: entry.name, dir: join(dir, entry.name) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The shell command that lays a task's repository out at "$STOXASTIC_DIR": a copy
 * of the fixture as a git repository with one commit, tagged so the check can
 * see what changed since.
 */
export function stageCommand(task: Task): string {
  const git = 'git -C "$STOXASTIC_DIR"';
  return [
    `cp -R ${quote(join(task.dir, 'repo'))} "$STOXASTIC_DIR"`,
    `${git} init -q`,
    `${git} config user.name stoxastic-eval`,
    `${git} config user.email stoxastic-eval@localhost`,
    `${git} add -A`,
    `${git} commit -qm fixture`,
    `${git} tag eval-fixture`,
  ].join(' && ');
}

/**
 * Run the task's hidden check on a result. Resolves with why it failed, or
 * undefined when it passed. A check runs what the worker wrote, so given the
 * worker's confinement it runs inside it.
 */
export async function check(task: Task, dir: string, box?: Sandbox): Promise<string | undefined> {
  const script = join(task.dir, 'check.sh');
  if (!existsSync(script)) return undefined;
  // A check that runs `node --test` must judge for itself, even when stoXastic's own tests are what started it.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  try {
    const options = { cwd: dir, env: { ...env, EVAL_TASK: task.dir }, timeoutMs: 120_000 };
    if (box) await confined(`sh ${quote(script)}`, box, options);
    else await run('sh', [script], options);
    return undefined;
  } catch (error) {
    return error instanceof ProcessError ? error.detail || 'the check failed' : String(error);
  }
}
