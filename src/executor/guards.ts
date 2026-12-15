import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk';
import type { Sandbox } from '../sandbox.ts';

export type Verdict = { allow: true } | { allow: false; reason: string };

/** Tools that read one file, tools that search a tree, and tools that write a file. */
const READS = ['Read'];
const SEARCHES = ['Glob', 'Grep'];
const WRITES = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'];
export const GUARDED = [...READS, ...SEARCHES, ...WRITES];

/** File names that hold secrets wherever they are. */
const SECRET = /^(\.env(\..*)?|.*\.pem|.*\.key|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\..*)?|\.netrc|\.npmrc|\.pypirc)$/i;

/** The path with every symbolic link followed, as far as the path exists. A link cannot point a check elsewhere. */
export function real(path: string): string {
  const missing: string[] = [];
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) {
    missing.unshift(basename(at));
    at = dirname(at);
  }
  return join(existsSync(at) ? realpathSync(at) : at, ...missing);
}

/** The directory a file pattern searches: its part before the first wildcard, read from `base`. */
function rootOf(pattern: string, base: string): string {
  const fixed = pattern.split(/[*?[{]/)[0]!;
  const start = resolve(base, fixed);
  // "src/" searches src. "src/id_" and "README.md" search the directory that holds them.
  return fixed === '' || fixed.endsWith('/') ? start : dirname(start);
}

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const no = (reason: string): Verdict => ({ allow: false, reason: `${reason} stoXastic keeps each worker to its own directory. If the work cannot be done without this, report blocked and say why.` });

/**
 * Decide whether a file tool may touch the path it names. The operating
 * system's sandbox confines a worker's shell; this confines the tools that
 * read and write files without one.
 */
export function guard(tool: string, input: unknown, box: Sandbox): Verdict {
  if (!GUARDED.includes(tool)) return { allow: true };
  const fields = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const given = fields.file_path ?? fields.notebook_path ?? fields.path ?? box.dir;
  if (typeof given !== 'string') return no('The path is not a string.');
  // A file pattern can name a place of its own: /somewhere/else/*, or ../beside/*.
  const named = tool === 'Glob' && typeof fields.pattern === 'string' ? rootOf(fields.pattern, resolve(box.dir, given)) : given;
  const path = real(isAbsolute(named) ? named : resolve(box.dir, named));
  const home = real(box.dir);
  const own = inside(path, home);
  const closed = (candidate: string) => box.unreadable.some((root) => inside(candidate, real(root))) && !box.readable.some((root) => inside(candidate, real(root)));

  if (WRITES.includes(tool)) {
    if (!own) return no(`${named} is outside your working directory.`);
    if (path.slice(home.length).split(sep).includes('.git')) return no(`${named} is git's own data; change it with git commands.`);
    return { allow: true };
  }
  if (closed(path)) return no(`${named} is not readable to workers.`);
  if (SEARCHES.includes(tool)) {
    // A search reads everything beneath its root, so the root may not hold anything closed.
    const holds = box.unreadable.some((root) => inside(real(root), path)) && !own;
    return holds ? no(`A search of ${named} would read places that are closed to workers. Search a narrower directory.`) : { allow: true };
  }
  if (!own && SECRET.test(basename(path))) return no(`${named} looks like a file of secrets outside your working directory.`);
  return { allow: true };
}

/** The guard as an Agent SDK hook: it runs before each file tool, and a hook that fails blocks the tool. */
export function guardHooks(box: Sandbox): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    PreToolUse: [
      {
        matcher: GUARDED.join('|'),
        onFailure: 'block',
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreToolUse') return {};
            const verdict = guard(input.tool_name, input.tool_input, box);
            if (verdict.allow) return {};
            return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } };
          },
        ],
      },
    ],
  };
}
