import { compact } from '../core/limits.ts';
import { span } from '../span.ts';
import { align } from '../trace.ts';

/** How one run of one task went. */
export interface Score {
  task: string;
  pass: boolean;
  /** How the worker's turn ended. */
  outcome: string;
  /** Why it did not pass. */
  why?: string;
  tokens: number;
  ms: number;
  turns: number;
  tools: number;
  /** How many times stoXastic sent the work back because it failed its proof. Absent in results from before proof existed. */
  sentBack?: number;
}

/** One run of the suite. */
export interface Results {
  at: string;
  /** The model providers in use, in order, each with its model. */
  models: string[];
  scores: Score[];
}

const total = (scores: Score[], field: 'tokens' | 'ms') => scores.reduce((sum, score) => sum + score[field], 0);
const passed = (scores: Score[]) => scores.filter((score) => score.pass).length;

export function renderResults(results: Results): string {
  const { scores } = results;
  const table = [
    ['Task', 'Result', 'Outcome', 'Tokens', 'Time', 'Turns', 'Tools', 'Sent back'],
    ...scores.map((score) => [score.task, score.pass ? 'pass' : 'FAIL', score.outcome, compact(score.tokens), span(score.ms), String(score.turns), String(score.tools), String(score.sentBack ?? '-')]),
  ];
  const failures = scores.filter((score) => !score.pass && score.why).map((score) => `  ${score.task}: ${score.why}`);
  return [
    `Model: ${results.models.join(', then ')}`,
    '',
    align(table),
    '',
    ...(failures.length ? ['Why each failed', ...failures, ''] : []),
    `${passed(scores)} of ${scores.length} passed  ·  ${compact(total(scores, 'tokens'))} tokens  ·  ${span(total(scores, 'ms'))}`,
  ].join('\n');
}

/** The share of a task's runs that passed, for results that repeat tasks. */
function rates(results: Results): Map<string, { rate: number; tokens: number }> {
  const out = new Map<string, { rate: number; tokens: number }>();
  for (const task of new Set(results.scores.map((score) => score.task))) {
    const runs = results.scores.filter((score) => score.task === task);
    out.set(task, { rate: passed(runs) / runs.length, tokens: total(runs, 'tokens') / runs.length });
  }
  return out;
}

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/** What changed between two runs of the suite, task by task. */
export function renderComparison(before: Results, after: Results): string {
  const was = rates(before);
  const now = rates(after);
  const shared = [...was.keys()].filter((task) => now.has(task));
  const rows = shared.map((task) => {
    const a = was.get(task)!;
    const b = now.get(task)!;
    const change = b.rate > a.rate ? 'better' : b.rate < a.rate ? 'WORSE' : 'same';
    const cost = a.tokens ? `${b.tokens >= a.tokens ? '+' : ''}${Math.round((100 * (b.tokens - a.tokens)) / a.tokens)}%` : '-';
    return [task, percent(a.rate), percent(b.rate), change, cost];
  });
  const mean = (side: Map<string, { rate: number }>) => (shared.length ? shared.reduce((sum, task) => sum + side.get(task)!.rate, 0) / shared.length : 0);
  return [
    `Before: ${before.models.join(', then ')}  (${before.at})`,
    `After:  ${after.models.join(', then ')}  (${after.at})`,
    '',
    align([['Task', 'Before', 'After', 'Change', 'Tokens'], ...rows]),
    '',
    `Passed: ${percent(mean(was))} before, ${percent(mean(now))} after, over the ${shared.length} tasks both ran.`,
  ].join('\n');
}
