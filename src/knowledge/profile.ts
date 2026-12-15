import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Usage } from '../core/model.ts';
import type { Consult, Executor } from '../executor/executor.ts';
import { runChecks, type Exec } from '../proof/checks.ts';

const line = z.string().trim().min(1).max(300);
/** A command, as one line. Anything else is not something stoXastic will run. */
const command = z.string().trim().min(1).max(200).regex(/^[^\n\r]+$/);

const shape = {
  summary: z.string().describe('What the repository is, in one or two sentences.'),
  layout: z.array(line).max(12).describe('Where things are, a line each, such as "src/core: the domain, no I/O".'),
  setup: z.array(command).max(5).describe('Commands that make a fresh clone ready to build and test, in order. Empty if it needs none.'),
  checks: z.array(command).max(6).describe('Commands that tell whether a change is good. Each finishes by itself and exits non-zero on failure.'),
  conventions: z.array(line).max(12).describe('Rules the code follows that a newcomer would break.'),
  hazards: z.array(line).max(8).describe('What goes wrong for someone who does not know.'),
};
const proposal = z.object(shape);
export type Proposal = z.infer<typeof proposal>;

/**
 * What stoXastic knows about a repository. The words are a surveying session's;
 * the commands are only those that passed when stoXastic ran them on a fresh clone.
 */
export interface Profile extends Proposal {
  at: string;
  /** The commit that was surveyed. */
  commit?: string;
  /** Commands the survey proposed that did not pass, and why. */
  dropped: Array<{ command: string; why: string }>;
}

export const profilePath = (stateDir: string) => join(stateDir, 'knowledge', 'repo.json');

export function loadProfile(stateDir: string): Profile | undefined {
  const path = profilePath(stateDir);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Profile;
  } catch {
    // A profile that cannot be read is no profile. `stoxastic learn` writes a new one.
    return undefined;
  }
}

export function saveProfile(stateDir: string, profile: Profile): void {
  const path = profilePath(stateDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`);
}

const instructions = () => readFileSync(join(import.meta.dirname, '../../prompts/surveyor.md'), 'utf8');

export interface Surveyed {
  proposal?: Proposal;
  error?: string;
  usage?: Usage;
  route?: string;
  model?: string;
}

/** Have a read-only session survey the repository in `dir`. */
export async function survey(executor: Executor, job: Pick<Consult, 'dir' | 'signal' | 'spent' | 'called'>): Promise<Surveyed> {
  if (!executor.consult) return { error: 'this executor cannot run a surveying session' };
  const { answer, ...rest } = await executor
    .consult({
      ...job,
      role: 'survey',
      instructions: instructions(),
      prompt: 'Survey the repository in your working directory and call the profile tool.',
      answer: { name: 'profile', description: 'Record what you learned about the repository. Call this exactly once, when your survey is complete.', shape },
    })
    .catch((error) => ({ answer: undefined, error: error instanceof Error ? error.message : String(error) }));
  if (answer === undefined) return { ...rest, error: rest.error ?? 'the surveying session ended without a profile' };
  const parsed = proposal.safeParse(answer);
  if (!parsed.success) return { ...rest, error: 'the surveying session gave a profile that could not be read' };
  return { ...rest, proposal: parsed.data };
}

/** One line of a failing command's output that says why: the first that names a failure, else the last with words in it. */
function why(output: string): string {
  const lines = output.split('\n').map((text) => text.trim()).filter((text) => /[A-Za-z]{3}/.test(text) && !/complete log of this run/i.test(text));
  const telling = lines.find((text) => /\b(error|fail(ed|ing|ure)?|missing|not found|cannot|no such)\b/i.test(text));
  return (telling ?? lines.at(-1) ?? 'it failed').slice(0, 200);
}

/**
 * Run what the survey proposed, on a fresh clone, and keep what passes. A
 * learned command is then a verified one: the surveying session's word, or a
 * line planted in a README, is never enough to make stoXastic run something later.
 */
export async function verify(proposed: Proposal, exec: Exec, minutes: number, signal?: AbortSignal): Promise<Pick<Profile, 'setup' | 'checks' | 'dropped'>> {
  const dropped: Profile['dropped'] = [];
  const keep = async (commands: string[]) => {
    const results = await runChecks([...new Set(commands)], exec, minutes, signal);
    for (const result of results.filter((ran) => !ran.ok)) dropped.push({ command: result.command, why: why(result.output) });
    return results.filter((ran) => ran.ok).map((ran) => ran.command);
  };
  // Setup first and in order: the checks need what it installs.
  const setup = await keep(proposed.setup);
  const checks = await keep(proposed.checks);
  return { setup, checks, dropped };
}

/** The profile as a worker is told it, at the start of each turn. */
export function profileFacts(profile: Profile): string[] {
  const list = (title: string, items: string[]) => (items.length ? [`${title}:\n${items.map((item) => `- ${item}`).join('\n')}`] : []);
  const ran = (commands: string[]) => commands.map((item) => `\`${item}\``);
  return [
    `What stoXastic learned about this repository on ${profile.at.slice(0, 10)}, from its own files. The commands passed when stoXastic ran them on a fresh clone.\n${profile.summary}`,
    ...list('Layout', profile.layout),
    ...list('Setup, which stoXastic runs in each new directory', ran(profile.setup)),
    ...list('Checks, which stoXastic will run itself before anyone is told your work is ready', ran(profile.checks)),
    ...list('Conventions', profile.conventions),
    ...list('Hazards', profile.hazards),
  ];
}

/** The profile as a person reads it. */
export function renderProfile(profile: Profile): string {
  const list = (title: string, items: string[]) => (items.length ? ['', title, ...items.map((item) => `  ${item}`)] : []);
  return [
    `Learned ${profile.at.slice(0, 10)}${profile.commit ? ` at ${profile.commit.slice(0, 7)}` : ''}`,
    profile.summary,
    ...list('Layout', profile.layout),
    ...list('Setup (passed on a fresh clone)', profile.setup),
    ...list('Checks (passed on a fresh clone)', profile.checks),
    ...list('Conventions', profile.conventions),
    ...list('Hazards', profile.hazards),
    ...list('Proposed, but did not pass, so not used', profile.dropped.map((item) => `${item.command}: ${item.why}`)),
  ].join('\n');
}
