import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Usage } from '../core/model.ts';
import type { Executor } from '../executor/executor.ts';
import { run } from '../process.ts';
import { execIn } from '../proof/checks.ts';
import { confined, sandboxFor, type Confine } from '../sandbox.ts';
import { saveProfile, survey, verify, type Profile } from './profile.ts';

export interface Learned {
  profile?: Profile;
  /** Why there is no profile. */
  error?: string;
  /** What the survey used. */
  usage?: Usage;
}

export interface LearnOptions {
  config: Config;
  executor: Executor;
  /** A clone of the repository to learn. */
  repo: string;
  /** What to survey there, such as origin/main. HEAD when not given. */
  ref?: string;
  signal?: AbortSignal;
  confine?: Confine;
  log?: (line: string) => void;
  now?: () => Date;
}

/**
 * Learn a repository: a read-only session surveys a fresh worktree of it, then
 * stoXastic runs every command the survey proposed in that worktree, confined as
 * a worker would be, and keeps the ones that pass. The result is saved for
 * every later turn.
 */
export async function learn(options: LearnOptions): Promise<Learned> {
  const { config, executor, repo } = options;
  const log = options.log ?? (() => {});
  const signal = options.signal ?? new AbortController().signal;
  const git = (...args: string[]) => run('git', ['-C', repo, ...args], { timeoutMs: 5 * 60_000 });
  const dir = join(config.stateDir, 'work', '_survey');

  // A fresh worktree, so nothing a past ticket left behind is taken for the repository.
  mkdirSync(join(config.stateDir, 'work'), { recursive: true });
  const clear = async () => {
    await git('worktree', 'remove', '--force', dir).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    await git('worktree', 'prune').catch(() => {});
  };
  if (existsSync(dir)) await clear();
  try {
    await git('worktree', 'add', '--detach', dir, options.ref ?? 'HEAD');
  } catch (error) {
    return { error: `could not make a worktree of ${repo}: ${error instanceof Error ? error.message : String(error)}` };
  }

  try {
    const commit = (await git('-C', dir, 'rev-parse', 'HEAD').catch(() => '')).trim() || undefined;
    log('surveying the repository');
    const surveyed = await survey(executor, { dir, signal });
    if (!surveyed.proposal) return { error: surveyed.error, usage: surveyed.usage };
    const { proposal } = surveyed;
    const proposed = proposal.setup.length + proposal.checks.length;
    if (proposed) log(`running the ${proposed} command${proposed === 1 ? '' : 's'} it proposed on a fresh worktree`);
    const verified = await verify(proposal, execIn(dir, sandboxFor(dir, config), options.confine ?? confined), config.proof.checkMinutes, signal);
    if (signal.aborted) return { error: 'stopped before it finished', usage: surveyed.usage };
    const profile: Profile = { ...proposal, ...verified, at: (options.now?.() ?? new Date()).toISOString(), commit };
    saveProfile(config.stateDir, profile);
    return { profile, usage: surveyed.usage };
  } finally {
    await clear();
  }
}
