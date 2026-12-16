import { createHash } from 'node:crypto';
import type { Usage } from '../core/model.ts';
import type { Activity, Executor } from '../executor/executor.ts';
import { changes, runChecks, type Checked, type Exec } from './checks.ts';
import { blocking, describeFinding, review, type Reviewed, type Verdict } from './review.ts';
import { scan } from './secrets.ts';

export interface ProofSettings {
  /** Shell commands that must pass in the ticket's directory, such as the repository's tests. */
  checks: string[];
  /** Whether a fresh session reviews the change. */
  review: boolean;
  /** How long one check command may run. */
  checkMinutes: number;
}

export interface ProofJob {
  dir: string;
  /** Runs a command in the directory, confined as the worker was. */
  exec: Exec;
  /** The commit the work started from. */
  base?: string;
  /** The branch the work will be merged into, such as origin/main. */
  upstream?: string;
  /** The change that last passed, as `digest` gave it. The same change is not proven twice. */
  proven?: string;
  /** What was asked for, in the requester's words. */
  request: string;
  /** What the worker said when it reported ready. */
  said: string;
  /** Values that must never appear in a change: stoXastic's own keys. */
  known: string[];
  signal: AbortSignal;
  spent?(usage: Usage): void;
  did?(activity: Activity): void;
}

/** What stoXastic itself established about work a worker called ready. */
export interface Proof {
  pass: boolean;
  /** For the person, when it passed: what was checked, in sentences. */
  checked: string[];
  /** For the worker, when it failed: everything that must be fixed. */
  findings: string[];
  /** For the trace: what failed, in a few words each. */
  failed: string[];
  /** For the trace: how each check went. */
  checks: Checked[];
  /** For the trace: the reviewer's verdict, in full. Absent when there was no review, or none could be had. */
  verdict?: Verdict;
  /** Why there is no verdict, when one was wanted. */
  unreviewed?: string;
  /** Names the change that was judged. */
  digest: string;
  /** What the review used. */
  usage?: Usage;
  route?: string;
  model?: string;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * Establish whether work a worker called ready is ready: no secret in the
 * change, the checks pass when stoXastic runs them, and a session that saw none
 * of the work finds nothing that must be fixed. Resolves with undefined when
 * there is nothing to prove: nothing changed and nothing is to be run, or this
 * very change has already passed.
 */
export async function prove(settings: ProofSettings, executor: Executor, job: ProofJob): Promise<Proof | undefined> {
  const diff = await changes(job.exec, job.base, job.upstream);
  if (!diff && settings.checks.length === 0) return undefined;
  const digest = createHash('sha256').update(diff ?? '').digest('hex');
  if (digest === job.proven) return undefined;

  const checked: string[] = [];
  const findings: string[] = [];
  const failed: string[] = [];

  // A secret in the change blocks whatever else is true of it.
  const leaks = diff ? scan(diff, job.known) : [];
  for (const leak of leaks) findings.push(`${leak.file}:${leak.line} holds ${leak.what}. Remove it from the change, and from the commits if it was committed.`);
  if (leaks.length) failed.push(`secrets: ${leaks.length}`);

  const results = await runChecks(settings.checks, job.exec, settings.checkMinutes, job.signal);
  for (const result of results.filter((check) => !check.ok)) {
    findings.push(`The check \`${result.command}\` failed when stoXastic ran it:\n${result.output}`);
    failed.push(`check: ${result.command}`);
  }
  if (results.length && results.every((check) => check.ok)) checked.push(`${results.map((check) => `\`${check.command}\``).join(', ')} passed.`);

  // A review of work that already fails its checks would be spent on the wrong thing.
  let reviewed: Reviewed | undefined;
  if (settings.review && diff && findings.length === 0 && !job.signal.aborted) {
    reviewed = await reviewOf(executor, job, diff, results);
    if (reviewed.verdict) {
      const must = blocking(reviewed.verdict);
      for (const found of must) findings.push(`The reviewer found: ${describeFinding(found)}`);
      if (must.length) failed.push(`review: ${count(must.length, 'must-fix finding')}`);
      const should = reviewed.verdict.findings.filter((found) => found.severity === 'should-fix');
      const noted = should.length ? ` It suggests: ${should.slice(0, 3).map(describeFinding).join(' ')}` : '';
      if (!must.length) checked.push(`A second session reviewed the change and found nothing that must be fixed.${noted}`);
    } else if (!job.signal.aborted) {
      // Said plainly, so nobody takes unreviewed work for reviewed.
      checked.push(`The change was not reviewed: ${reviewed.error}.`);
    }
  }

  return {
    pass: findings.length === 0,
    checked,
    findings,
    failed,
    checks: results,
    verdict: reviewed?.verdict,
    unreviewed: reviewed && !reviewed.verdict ? reviewed.error : undefined,
    digest,
    usage: reviewed?.usage,
    route: reviewed?.route,
    model: reviewed?.model,
  };
}

/** One review, tried once more when the session ends without a verdict. The tokens of both tries count. */
async function reviewOf(executor: Executor, job: ProofJob, diff: string, checks: Checked[]): Promise<Reviewed> {
  const ask = () => review(executor, { dir: job.dir, signal: job.signal, spent: job.spent, did: job.did, request: job.request, said: job.said, diff, checks });
  const first = await ask();
  if (first.verdict || job.signal.aborted || !executor.consult) return first;
  const second = await ask();
  const usage = first.usage || second.usage ? { input: (first.usage?.input ?? 0) + (second.usage?.input ?? 0), output: (first.usage?.output ?? 0) + (second.usage?.output ?? 0) } : undefined;
  return { ...second, usage };
}
