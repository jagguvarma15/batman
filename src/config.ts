import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';

/** What the config may set for one model provider. Keys never go here; they live in the environment. */
const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

/** One kind of session: where it runs and how hard it thinks. Anything left out is as for every session. */
const role = z
  .object({
    use: z
      .union([z.string(), z.array(z.string()).min(1)])
      .transform((use) => (Array.isArray(use) ? use : [use]))
      .optional(),
    /** The model for the first of its providers. */
    model: z.string().optional(),
    effort: effort.optional(),
  })
  .strict();

const settings = z
  .object({
    model: z.string().optional(),
    /** A cheaper model for Claude Code's background work, such as summaries. */
    smallModel: z.string().optional(),
    baseUrl: z.string().optional(),
    /** The model's context window in tokens, so the worker compacts before it overflows. */
    contextWindow: z.number().int().positive().optional(),
  })
  .strict();

const schema = z.object({
  /** Where state, the local inbox and ticket directories live. */
  stateDir: z.string().default('.stoxastic'),
  /** How many tickets may have a turn running at once. */
  concurrency: z.number().int().min(1).default(2),
  pollSeconds: z.number().min(1).default(30),
  /** What bounds the work. Set one to null to remove that limit. */
  limits: z
    .object({
      /** Minutes one turn may run before it is stopped and its ticket paused. */
      turnMinutes: z.number().positive().nullable().default(60),
      /** Tokens one ticket may use, read and written, before it is paused for a person. */
      ticketTokens: z.number().int().positive().nullable().default(20_000_000),
      /** Tokens all tickets together may use in one day. Once used up, nothing runs until the next day. */
      dailyTokens: z.number().int().positive().nullable().default(200_000_000),
    })
    .strict()
    .prefault({}),
  /** What stoXastic learns about the repository it works on. */
  knowledge: z
    .object({
      /** Learn the repository before the first ticket, when nothing is known of it yet. */
      auto: z.boolean().default(true),
    })
    .strict()
    .prefault({}),
  /** What stoXastic establishes for itself before a person is told work is ready. */
  proof: z
    .object({
      /** Shell commands that must pass in the ticket's directory, such as "npm test". */
      checks: z.array(z.string().min(1)).default([]),
      /** Have a fresh session, which saw none of the work, review the change. */
      review: z.boolean().default(true),
      /** How many times in a row work may fail its proof before a person is told it is blocked. */
      rounds: z.number().int().min(1).default(3),
      /** How long one check command may run. */
      checkMinutes: z.number().positive().default(15),
    })
    .strict()
    .prefault({}),
  /** What a worker's commands and file tools are confined to. */
  sandbox: z
    .object({
      /** Off means workers run commands as you, unconfined. stoXastic says so at every start. */
      enabled: z.boolean().default(true),
      /** Hosts a worker's commands may reach, besides GitHub and the package registries. */
      network: z.array(z.string()).default([]),
      /** Paths no worker may read, besides the built-in credential stores, the .env file and stoXastic's state. */
      deny: z.array(z.string()).default([]),
      /** Paths a worker's commands may write, besides its own directory and the package caches. */
      write: z.array(z.string()).default([]),
    })
    .strict()
    .prefault({}),
  /** Where the model runs. Each name is a definition in providers/. */
  models: z
    .object({
      /** The providers to use, in order of preference. A later one takes over when an earlier one cannot serve. */
      use: z
        .union([z.string(), z.array(z.string()).min(1)])
        .default(['claude'])
        .transform((use) => (Array.isArray(use) ? use : [use])),
      settings: z.record(z.string(), settings).default({}),
      /** How long a provider that failed is passed over before it is tried again. */
      cooldownSeconds: z.number().min(0).default(300),
      /**
       * A model of its own for a kind of session: work does a ticket, review
       * judges it before a person is told, survey learns a repository.
       */
      roles: z.object({ work: role.optional(), review: role.optional(), survey: role.optional() }).strict().default({}),
    })
    .prefault({}),
  executor: z
    .object({
      /** Older configs named the Claude model here. It is now models.settings.claude.model. */
      model: z.string().optional(),
      /** Shell command run once before a ticket's first turn, in the work root. Typically creates the checkout. */
      prepare: z.string().optional(),
      /**
       * Shell commands run in a ticket's fresh directory before its first turn, such as "npm ci",
       * so the worker can build and test at once. Without this, the learned setup is used.
       */
      setup: z.array(z.string().min(1)).optional(),
      /** The only tools a worker may use; anything else is denied without asking. */
      allowedTools: z.array(z.string()).default(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'Agent']),
      /** Denied even when allowedTools would allow them. A guard against mistakes, not a sandbox. */
      disallowedTools: z
        .array(z.string())
        .default([
          'Bash(gh pr merge*)',
          // Only the host takes a pull request out of draft, once the work is proven.
          'Bash(gh pr ready*)',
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
          /** The text that addresses the agent in a comment, such as "@stoxastic". */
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

export type Config = z.infer<typeof schema> & {
  /** The directory the config file is in. Its .env holds the keys. */
  home: string;
};

export const CONFIG_FILE = 'stoxastic.config.json';

/** The directory a config file lives in. Its .env and its own providers/ are read from there. */
export const configDir = (path = CONFIG_FILE) => resolve(path, '..');

/**
 * Read KEY=value lines from a .env file into the environment. A variable that
 * is already set keeps its value, so the shell always wins over the file.
 * Returns the names the file sets: they are stoXastic's own, and no worker is given them.
 */
export function loadEnv(file: string, env: Record<string, string | undefined> = process.env): string[] {
  if (!existsSync(file)) return [];
  const values = parseEnv(readFileSync(file, 'utf8'));
  for (const [name, value] of Object.entries(values)) {
    if (env[name] === undefined) env[name] = value;
  }
  return Object.keys(values);
}

export function loadConfig(path = CONFIG_FILE, env: Record<string, string | undefined> = process.env): Config {
  const file = resolve(path);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const config = schema.parse(raw);
  const { models } = config;
  if (config.executor.model && !models.settings.claude?.model) models.settings.claude = { ...models.settings.claude, model: config.executor.model };
  // For one run: STOXASTIC_PROVIDER=ollama,openrouter STOXASTIC_MODEL=qwen3-coder stoxastic run
  if (env.STOXASTIC_PROVIDER) models.use = env.STOXASTIC_PROVIDER.split(',').map((name) => name.trim()).filter(Boolean);
  const first = models.use[0];
  if (env.STOXASTIC_MODEL && first) models.settings[first] = { ...models.settings[first], model: env.STOXASTIC_MODEL };
  // Relative to the config file, so the CLI works from any directory with --config.
  const here = (path: string) => resolve(file, '..', path);
  const github = config.sources.github;
  return {
    ...config,
    home: here('.'),
    stateDir: here(config.stateDir),
    sources: { ...config.sources, github: github && { ...github, checkout: github.checkout && here(github.checkout) } },
  };
}

export function exampleConfig(): string {
  return `${JSON.stringify(
    {
      stateDir: '.stoxastic',
      concurrency: 2,
      pollSeconds: 30,
      limits: { turnMinutes: 60, ticketTokens: 20_000_000, dailyTokens: 200_000_000 },
      proof: { checks: [], review: true, rounds: 3, checkMinutes: 15 },
      sandbox: { enabled: true, network: [], deny: [], write: [] },
      knowledge: { auto: true },
      models: { use: ['claude'], settings: { claude: { model: 'claude-opus-5-5' } }, roles: { survey: { effort: 'low' } } },
      sources: {
        local: { allow: [userInfo().username] },
        github: { repo: 'OWNER/REPO', mention: '@stoxastic', allow: ['your-github-login'], checkout: '../path/to/a/clone' },
      },
    },
    null,
    2,
  )}\n`;
}
