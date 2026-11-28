import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  /** Where state, the local inbox and ticket directories live. */
  stateDir: z.string().default('.batman'),
  /** How many tickets may have a turn running at once. */
  concurrency: z.number().int().min(1).default(2),
  pollSeconds: z.number().min(1).default(30),
  executor: z
    .object({
      model: z.string().default('claude-opus-5-5'),
      /** Shell command run once before a ticket's first turn, in the work root. Typically creates the checkout. */
      prepare: z.string().optional(),
      /** The only tools a worker may use; anything else is denied without asking. */
      allowedTools: z.array(z.string()).default(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']),
      /** Denied even when allowedTools would allow them. A guard against mistakes, not a sandbox. */
      disallowedTools: z
        .array(z.string())
        .default([
          'Bash(gh pr merge*)',
          'Bash(git push --force*)',
          'Bash(git push -f*)',
          'Bash(git push origin main*)',
          'Bash(git push origin master*)',
          'Bash(git push origin HEAD:main*)',
          'Bash(git push origin HEAD:master*)',
        ]),
    })
    .prefault({}),
  sources: z
    .object({
      local: z.object({ allow: z.array(z.string()) }).optional(),
      github: z
        .object({
          /** owner/name */
          repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
          /** The text that addresses the agent in a comment, such as "@batman". */
          mention: z.string().min(2),
          /** GitHub logins that may ask for work. */
          allow: z.array(z.string()),
          /** A local clone of the repository. Each ticket then works in its own git worktree on its own branch. */
          checkout: z.string().optional(),
        })
        .optional(),
    })
    .default({ local: { allow: [userInfo().username] } }),
});

export type Config = z.infer<typeof schema>;

export const CONFIG_FILE = 'batman.config.json';

export function loadConfig(path = CONFIG_FILE): Config {
  const file = resolve(path);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const config = schema.parse(raw);
  // Relative to the config file, so the CLI works from any directory with --config.
  const here = (path: string) => resolve(file, '..', path);
  const github = config.sources.github;
  return {
    ...config,
    stateDir: here(config.stateDir),
    sources: { ...config.sources, github: github && { ...github, checkout: github.checkout && here(github.checkout) } },
  };
}

export function exampleConfig(): string {
  return `${JSON.stringify(
    {
      stateDir: '.batman',
      concurrency: 2,
      pollSeconds: 30,
      executor: { model: 'claude-opus-5-5' },
      sources: {
        local: { allow: [userInfo().username] },
        github: { repo: 'OWNER/REPO', mention: '@batman', allow: ['your-github-login'], checkout: '../path/to/a/clone' },
      },
    },
    null,
    2,
  )}\n`;
}
