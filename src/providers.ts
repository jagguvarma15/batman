import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { Grant, Upstream } from './router/server.ts';

/**
 * A model provider is data: where requests go, which variable holds the key,
 * and which API it speaks. Definitions live as JSON in `providers/`, one file
 * per provider, and a file of the same name next to the config replaces a
 * built-in one.
 */
const definition = z
  .object({
    title: z.string(),
    /**
     * native: Claude Code reaches it itself, with its own credentials.
     * anthropic: speaks the Anthropic Messages API; the router passes requests through.
     * openai: speaks the Chat Completions API; the router translates.
     */
    dialect: z.enum(['native', 'anthropic', 'openai']),
    baseUrl: z.string().optional(),
    /** A variable that overrides baseUrl. */
    baseUrlEnv: z.string().optional(),
    /** The variable that holds the key. */
    keyEnv: z.string().optional(),
    /** Local servers usually need no key. */
    keyOptional: z.boolean().default(false),
    auth: z.enum(['bearer', 'x-api-key']).default('bearer'),
    /** Other variables that must be set. */
    requires: z.array(z.string()).default([]),
    /** native only: variables handed to Claude Code when set. */
    optional: z.array(z.string()).default([]),
    /** native only: the switches that select this provider in Claude Code. */
    env: z.record(z.string(), z.string()).default({}),
    model: z.string().optional(),
    smallModel: z.string().optional(),
    contextWindow: z.number().int().positive().optional(),
    /** The provider serves Claude models under their own names, so requests keep the name they came with. */
    passModel: z.boolean().default(false),
    quirks: z
      .object({
        maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).default('max_tokens'),
        drop: z.array(z.string()).default([]),
      })
      .prefault({}),
    headers: z.record(z.string(), z.string()).default({}),
    /** The script that starts this provider's server, for the ones that run locally. */
    serve: z.string().optional(),
    docs: z.string().optional(),
  })
  .strict();

export type Definition = z.infer<typeof definition>;

/** The definitions that ship with stoXastic. */
export const BUILT_IN = join(import.meta.dirname, '../providers');

/** A script that ships with stoXastic, by its full path: an installed stoXastic is not run from its own folder. */
function shipped(script: string): string {
  const path = join(import.meta.dirname, '..', script);
  if (!existsSync(path)) return script;
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/** Read every definition in the given directories. A later directory replaces an earlier one's provider of the same name. */
export function loadProviders(dirs: string[] = [BUILT_IN]): Record<string, Definition> {
  const providers: Record<string, Definition> = {};
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json')).sort()) {
      const parsed = definition.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (!parsed.success) throw new Error(`${join(dir, file)} is not a valid provider definition: ${z.prettifyError(parsed.error)}`);
      providers[basename(file, '.json')] = parsed.data;
    }
  }
  return providers;
}

/** What the central config may set for one provider. */
export interface Settings {
  model?: string;
  smallModel?: string;
  baseUrl?: string;
  contextWindow?: number;
}

/** A provider made concrete: its definition, the config's settings and the environment's keys, joined. */
export interface Route {
  name: string;
  title: string;
  dialect: Definition['dialect'];
  baseUrl?: string;
  key?: string;
  /** The variable the key is read from, for telling a person what to set. */
  keyEnv?: string;
  auth: Definition['auth'];
  model: string;
  smallModel?: string;
  contextWindow?: number;
  passModel: boolean;
  quirks: Definition['quirks'];
  headers: Record<string, string>;
  /** native only: switches set for Claude Code, and variables handed to it. */
  env: Record<string, string>;
  keep: string[];
  /** What must be set before this route can work. Empty when it is ready to try. */
  missing: string[];
  serve?: string;
  docs?: string;
}

type Env = Record<string, string | undefined>;

export function resolveRoute(name: string, provider: Definition, settings: Settings = {}, env: Env = process.env): Route {
  const missing: string[] = [];
  const key = provider.keyEnv ? env[provider.keyEnv] || undefined : undefined;
  if (provider.keyEnv && !key && !provider.keyOptional) missing.push(provider.keyEnv);
  for (const variable of provider.requires) if (!env[variable]) missing.push(variable);

  const baseUrl = (settings.baseUrl ?? (provider.baseUrlEnv ? env[provider.baseUrlEnv] : undefined) ?? provider.baseUrl)?.replace(/\/+$/, '');
  if (provider.dialect !== 'native' && !baseUrl) missing.push(provider.baseUrlEnv ?? `models.settings.${name}.baseUrl`);
  const model = settings.model ?? provider.model ?? '';
  if (!model) missing.push(`a model name (models.settings.${name}.model in the config, or STOXASTIC_MODEL)`);

  return {
    name,
    title: provider.title,
    dialect: provider.dialect,
    baseUrl,
    key,
    keyEnv: provider.keyEnv,
    auth: provider.auth,
    model,
    smallModel: settings.smallModel ?? provider.smallModel,
    contextWindow: settings.contextWindow ?? provider.contextWindow,
    passModel: provider.passModel,
    quirks: provider.quirks,
    headers: provider.headers,
    env: provider.env,
    keep: [...provider.requires, ...provider.optional],
    missing,
    serve: provider.serve && shipped(provider.serve),
    docs: provider.docs,
  };
}

/** The routes to try, in the config's order of preference. */
export function resolveRoutes(
  models: { use: string[]; settings: Record<string, Settings> },
  providers: Record<string, Definition>,
  env: Env = process.env,
): Route[] {
  return models.use.map((name) => {
    const provider = providers[name];
    if (!provider) throw new Error(`Unknown model provider "${name}". Known providers: ${Object.keys(providers).join(', ')}.`);
    return resolveRoute(name, provider, models.settings[name], env);
  });
}

/** Every variable that holds a provider's key. None of them belongs in a worker's environment. */
export function secretsOf(providers: Record<string, Definition>, own: string[] = []): string[] {
  const names = Object.values(providers).flatMap((provider) => [
    ...(provider.keyEnv ? [provider.keyEnv] : []),
    ...(provider.dialect === 'native' ? [] : provider.requires),
  ]);
  // What .env sets is stoXastic's own, whatever it is called. Only a GitHub token is there for a worker's pushes.
  const mine = own.filter((name) => name !== 'GH_TOKEN' && name !== 'GITHUB_TOKEN');
  return [...new Set([...names, 'CLAUDE_CODE_OAUTH_TOKEN', ...mine])];
}

/** The route as the router sees it. Only routed providers have one. */
export function upstreamOf(route: Route): Upstream {
  if (route.dialect === 'native' || !route.baseUrl) throw new Error(`${route.name} is not reached through the router.`);
  return {
    name: route.name,
    dialect: route.dialect,
    baseUrl: route.baseUrl,
    key: route.key,
    auth: route.auth,
    model: route.model,
    smallModel: route.smallModel,
    passModel: route.passModel,
    quirks: route.quirks,
    headers: route.headers,
  };
}

/**
 * The environment a worker runs in. It starts from stoXastic's own, minus
 * everything that says where model requests go and every provider key, so a
 * stray variable in the operator's shell never picks the endpoint and the
 * worker's shell commands never see a key. What the route needs is then added:
 * for a routed provider, only the router's local address and the turn's token.
 */
export function workerEnv(route: Route, env: Env, secrets: string[], grant?: Pick<Grant, 'baseUrl' | 'token'>): Env {
  const out: Env = {};
  for (const [name, value] of Object.entries(env)) {
    const routing = name.startsWith('ANTHROPIC_') || /^CLAUDE_CODE_USE_(?!POWERSHELL)/.test(name) || name === 'CLAUDE_CODE_SUBAGENT_MODEL';
    if (!routing && !secrets.includes(name)) out[name] = value;
  }

  if (route.dialect === 'native') {
    // Claude Code authenticates for itself here, so it is handed what its provider reads.
    for (const name of route.keep) if (env[name]) out[name] = env[name];
    Object.assign(out, route.env);
    if (route.smallModel) out.ANTHROPIC_DEFAULT_HAIKU_MODEL = route.smallModel;
    return out;
  }

  if (!grant) throw new Error(`${route.name} is reached through the router and needs a grant.`);
  out.ANTHROPIC_BASE_URL = grant.baseUrl;
  out.ANTHROPIC_AUTH_TOKEN = grant.token;
  // Set but empty: Claude Code must not fall back to a stored login or key.
  out.ANTHROPIC_API_KEY = '';
  out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  if (route.smallModel) out.ANTHROPIC_DEFAULT_HAIKU_MODEL = route.smallModel;
  if (!route.passModel) {
    // Every name Claude Code might ask for resolves to a model this provider serves.
    out.ANTHROPIC_DEFAULT_OPUS_MODEL = route.model;
    out.ANTHROPIC_DEFAULT_SONNET_MODEL = route.model;
    out.ANTHROPIC_DEFAULT_HAIKU_MODEL = route.smallModel ?? route.model;
    out.CLAUDE_CODE_SUBAGENT_MODEL = route.model;
    // Other servers refuse request fields that only Anthropic's API knows.
    out.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  }
  if (route.contextWindow) out.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(route.contextWindow);
  return out;
}

/** Where a route sends requests, for a person to read. */
export function describe(route: Route): string {
  return `${route.name} · ${route.model || 'no model'}${route.baseUrl ? ` at ${route.baseUrl}` : ''}`;
}
