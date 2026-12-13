import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Consult, Consulted, Executor } from '../executor/executor.ts';
import type { Checked } from './checks.ts';

const finding = z.object({
  severity: z.enum(['must-fix', 'should-fix', 'note']).describe('must-fix: the work goes back. should-fix: a real weakness, acceptable as is. note: worth knowing.'),
  where: z.string().optional().describe('The file and line, such as src/total.ts:14.'),
  what: z.string().describe('What is wrong and what would fix it, in one or two sentences.'),
});

const shape = {
  pass: z.boolean().describe('True when nothing must be fixed.'),
  summary: z.string().describe('The verdict in one sentence.'),
  findings: z.array(finding).describe('Everything you found. Empty when there is nothing.'),
};
const verdict = z.object(shape);

export type Finding = z.infer<typeof finding>;
export type Verdict = z.infer<typeof verdict>;

/** The most of a diff a reviewer is handed. Beyond it, it reads the files. */
const MOST = 60_000;

const instructions = () => readFileSync(join(import.meta.dirname, '../../prompts/reviewer.md'), 'utf8');

export function reviewPrompt(request: string, said: string, diff: string, checks: Checked[]): string {
  const ran = checks.length
    ? checks.map((check) => `- \`${check.command}\`: ${check.ok ? 'passed' : `FAILED\n${check.output}`}`).join('\n')
    : 'No check commands are configured, so nothing was run. Whether the change is tested is for you to judge from the code.';
  const cut = diff.length > MOST ? `\n\n(The diff is ${diff.length} characters long and is cut here. Read the changed files for the rest.)` : '';
  return [
    `<request>\n${request}\n</request>`,
    `<author-says>\n${said}\n</author-says>`,
    `<checks>\n${ran}\n</checks>`,
    `<diff>\n${diff.slice(0, MOST)}${cut}\n</diff>`,
    'Review this change against the request and call the verdict tool.',
  ].join('\n\n');
}

export interface Reviewed extends Omit<Consulted, 'answer'> {
  /** Absent when the reviewing session did not give a usable verdict. `error` then says why. */
  verdict?: Verdict;
}

/** Have a fresh session review the change. It never throws: a review that cannot be had is reported, not hidden. */
export async function review(executor: Executor, job: Pick<Consult, 'dir' | 'signal' | 'spent' | 'called'> & { request: string; said: string; diff: string; checks: Checked[] }): Promise<Reviewed> {
  if (!executor.consult) return { error: 'this executor cannot run a reviewing session' };
  const { request, said, diff, checks, ...where } = job;
  const consulted = await executor
    .consult({
      ...where,
      role: 'review',
      instructions: instructions(),
      prompt: reviewPrompt(request, said, diff, checks),
      answer: { name: 'verdict', description: 'Give your verdict on the change. Call this exactly once, when your review is complete.', shape },
    })
    .catch((error): Consulted => ({ error: error instanceof Error ? error.message : String(error) }));
  const { answer, ...rest } = consulted;
  if (answer === undefined) return { ...rest, error: rest.error ?? 'the reviewing session ended without a verdict' };
  const parsed = verdict.safeParse(answer);
  if (!parsed.success) return { ...rest, error: 'the reviewing session gave a verdict that could not be read' };
  return { ...rest, verdict: parsed.data };
}

/** What sends the work back. A verdict that fails without naming a must-fix is itself the finding. */
export function blocking(given: Verdict): Finding[] {
  const must = given.findings.filter((found) => found.severity === 'must-fix');
  if (must.length || given.pass) return must;
  return [{ severity: 'must-fix', what: given.summary }];
}

export const describeFinding = (found: Finding) => `${found.where ? `${found.where}: ` : ''}${found.what}`;
