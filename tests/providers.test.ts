import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { renderProviders } from '../src/cli.ts';
import { loadConfig, loadEnv } from '../src/config.ts';
import { BUILT_IN, loadProviders, resolveRoute, resolveRoutes, secretsOf, upstreamOf, workerEnv } from '../src/providers.ts';

const providers = loadProviders();
const grant = { baseUrl: 'http://127.0.0.1:4111', token: 'turn-token' };

/** Write a config file in a fresh directory and return its path. */
function configFile(content: object): string {
  const dir = mkdtempSync(join(tmpdir(), 'stoxastic-config-'));
  writeFileSync(join(dir, 'stoxastic.config.json'), JSON.stringify(content));
  return join(dir, 'stoxastic.config.json');
}

test('every built-in provider definition is valid, and the first choices are all there', () => {
  for (const name of ['claude', 'anthropic', 'openai', 'gemini', 'vllm', 'ollama', 'nvidia', 'nim', 'openrouter', 'custom', 'custom-openai']) {
    assert.ok(providers[name], `${name} is defined`);
  }
  for (const [name, provider] of Object.entries(providers)) {
    // A routed provider must say where it is, or which variable says so.
    if (provider.dialect !== 'native') assert.ok(provider.baseUrl ?? provider.baseUrlEnv, `${name} has an address`);
    if (provider.dialect === 'native') assert.equal(provider.baseUrl, undefined, `${name} is reached by Claude Code itself`);
  }
});

test('a route joins the definition, the config and the environment', () => {
  const ollama = resolveRoute('ollama', providers.ollama!, { model: 'qwen3-coder' }, {});
  assert.deepEqual(ollama.missing, []);
  assert.equal(ollama.baseUrl, 'http://localhost:11434');
  assert.equal(ollama.dialect, 'anthropic');

  // The config's address wins over the variable's, which wins over the built-in one. A trailing slash is dropped.
  assert.equal(resolveRoute('ollama', providers.ollama!, { model: 'm' }, { OLLAMA_BASE_URL: 'http://gpu:11434/' }).baseUrl, 'http://gpu:11434');
  assert.equal(resolveRoute('ollama', providers.ollama!, { model: 'm', baseUrl: 'http://box:1' }, { OLLAMA_BASE_URL: 'http://gpu:11434' }).baseUrl, 'http://box:1');

  const openai = resolveRoute('openai', providers.openai!, { model: 'some-model' }, { OPENAI_API_KEY: 'sk-real' });
  assert.equal(openai.key, 'sk-real');
  assert.equal(openai.dialect, 'openai');
  assert.equal(upstreamOf(openai).quirks.maxTokensField, 'max_completion_tokens');
});

test('what a provider still needs is named: its key, its address, a model', () => {
  assert.deepEqual(resolveRoute('openai', providers.openai!, { model: 'm' }, {}).missing, ['OPENAI_API_KEY']);
  assert.deepEqual(resolveRoute('vertex', providers.vertex!, { model: 'm' }, { CLOUD_ML_REGION: 'us-east5' }).missing, ['ANTHROPIC_VERTEX_PROJECT_ID']);
  assert.deepEqual(resolveRoute('custom', providers.custom!, { model: 'm' }, {}).missing, ['CUSTOM_BASE_URL']);
  assert.match(resolveRoute('ollama', providers.ollama!, {}, {}).missing[0] ?? '', /^a model name \(models\.settings\.ollama\.model/);
  // Claude has a default model and needs no key of its own.
  assert.deepEqual(resolveRoute('claude', providers.claude!, {}, {}).missing, []);
});

test('an unknown provider name is refused with the names that exist', () => {
  assert.throws(() => resolveRoutes({ use: ['olama'], settings: {} }, providers, {}), /Unknown model provider "olama"\. Known providers: .*ollama/);
});

test('a routed worker sees the router and its turn token, and no key or stray endpoint', () => {
  const shell = {
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'https://stray.example',
    ANTHROPIC_API_KEY: 'sk-ant-real',
    OPENAI_API_KEY: 'sk-openai-real',
    OPENROUTER_API_KEY: 'sk-or-real',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-real',
    GH_TOKEN: 'needed-by-gh',
  };
  const route = resolveRoute('openai', providers.openai!, { model: 'big', smallModel: 'small', contextWindow: 200000 }, shell);
  const env = workerEnv(route, shell, secretsOf(providers), grant);

  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4111');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'turn-token');
  assert.equal(env.ANTHROPIC_API_KEY, '');
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'big');
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'big');
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'small');
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'big');
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
  // What the worker's own tools need is untouched.
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.GH_TOKEN, 'needed-by-gh');
  for (const secret of ['sk-ant-real', 'sk-openai-real', 'sk-or-real', 'oauth-real', 'stray.example']) {
    assert.ok(!JSON.stringify(env).includes(secret), `${secret} is not in the worker's environment`);
  }
  assert.throws(() => workerEnv(route, shell, secretsOf(providers)), /needs a grant/);
});

test('Claude models keep their names on the Anthropic API', () => {
  const route = resolveRoute('anthropic', providers.anthropic!, {}, { ANTHROPIC_API_KEY: 'sk-ant-real' });
  const env = workerEnv(route, { ANTHROPIC_API_KEY: 'sk-ant-real' }, secretsOf(providers), grant);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, '');
  assert.equal(upstreamOf(route).auth, 'x-api-key');
  assert.equal(upstreamOf(route).passModel, true);
});

test('a native worker gets its provider switches and nothing that points elsewhere', () => {
  const shell = { ANTHROPIC_BASE_URL: 'https://stray.example', ANTHROPIC_API_KEY: 'sk-ant-real', OPENAI_API_KEY: 'sk-openai-real', AWS_REGION: 'us-east-1', AWS_PROFILE: 'work' };
  const claude = workerEnv(resolveRoute('claude', providers.claude!, {}, shell), shell, secretsOf(providers));
  assert.equal(claude.ANTHROPIC_BASE_URL, undefined);
  // Claude Code reads this key itself, as it always has.
  assert.equal(claude.ANTHROPIC_API_KEY, 'sk-ant-real');
  assert.equal(claude.OPENAI_API_KEY, undefined);

  const bedrock = workerEnv(resolveRoute('bedrock', providers.bedrock!, { model: 'm' }, shell), shell, secretsOf(providers));
  assert.equal(bedrock.CLAUDE_CODE_USE_BEDROCK, '1');
  assert.equal(bedrock.AWS_REGION, 'us-east-1');
  assert.equal(bedrock.AWS_PROFILE, 'work');
  assert.equal(bedrock.ANTHROPIC_API_KEY, undefined);
});

test('the config names providers in order; one name alone and an old executor.model still load', () => {
  const chain = loadConfig(configFile({ models: { use: ['claude', 'ollama'], settings: { ollama: { model: 'qwen3-coder' } } } }), {});
  assert.deepEqual(chain.models.use, ['claude', 'ollama']);
  assert.equal(chain.models.cooldownSeconds, 300);

  assert.deepEqual(loadConfig(configFile({ models: { use: 'ollama' } }), {}).models.use, ['ollama']);
  assert.deepEqual(loadConfig(configFile({}), {}).models.use, ['claude']);

  const old = loadConfig(configFile({ executor: { model: 'claude-sonnet-5-5' } }), {});
  assert.equal(old.models.settings.claude?.model, 'claude-sonnet-5-5');
  // A key in the config file is refused: keys live in the environment.
  assert.throws(() => loadConfig(configFile({ models: { settings: { openai: { apiKey: 'sk-oops' } } } }), {}));
});

test('STOXASTIC_PROVIDER and STOXASTIC_MODEL override the config for one run', () => {
  const file = configFile({ models: { use: ['claude'], settings: { ollama: { baseUrl: 'http://gpu:11434' } } } });
  const config = loadConfig(file, { STOXASTIC_PROVIDER: 'ollama, openrouter', STOXASTIC_MODEL: 'qwen3-coder' });
  assert.deepEqual(config.models.use, ['ollama', 'openrouter']);
  assert.deepEqual(config.models.settings.ollama, { baseUrl: 'http://gpu:11434', model: 'qwen3-coder' });
});

test('a .env file fills in what is unset and never overrides the shell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stoxastic-env-'));
  writeFileSync(join(dir, '.env'), '# keys\nOPENAI_API_KEY=from-file\nGEMINI_API_KEY="quoted value"\nEMPTY=\n');
  const env: Record<string, string | undefined> = { OPENAI_API_KEY: 'from-shell' };
  const names = loadEnv(join(dir, '.env'), env);
  assert.equal(env.OPENAI_API_KEY, 'from-shell');
  assert.equal(env.GEMINI_API_KEY, 'quoted value');
  assert.deepEqual(names.sort(), ['EMPTY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'], 'every name the file sets, whether or not the shell had it');
  assert.deepEqual(loadEnv(join(dir, 'missing.env'), env), []);
});

test('nothing .env sets reaches a worker, whatever it is called, except a GitHub token', () => {
  const secrets = secretsOf(providers, ['DATABASE_URL', 'GH_TOKEN', 'GITHUB_TOKEN']);
  assert.ok(secrets.includes('DATABASE_URL') && !secrets.includes('GH_TOKEN') && !secrets.includes('GITHUB_TOKEN'));
  const env = { PATH: '/bin', DATABASE_URL: 'postgres://production', GH_TOKEN: 'for-pushes', OPENAI_API_KEY: 'key' };
  const worker = workerEnv(resolveRoute('ollama', providers.ollama!), env, secrets, { baseUrl: 'http://127.0.0.1:1', token: 't' });
  assert.equal(worker.DATABASE_URL, undefined);
  assert.equal(worker.OPENAI_API_KEY, undefined);
  assert.equal(worker.GH_TOKEN, 'for-pushes');
  assert.equal(worker.PATH, '/bin');
});

test('a definition next to the config replaces the built-in one, and a broken one is named', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stoxastic-providers-'));
  mkdirSync(join(dir, 'providers'));
  writeFileSync(join(dir, 'providers', 'ollama.json'), JSON.stringify({ title: 'Our GPU box', dialect: 'anthropic', baseUrl: 'http://gpu:11434', model: 'house-model' }));
  writeFileSync(join(dir, 'providers', 'inhouse.json'), JSON.stringify({ title: 'In-house gateway', dialect: 'openai', baseUrl: 'https://llm.internal/v1', keyEnv: 'INHOUSE_KEY' }));
  const mine = loadProviders([BUILT_IN, join(dir, 'providers')]);
  assert.equal(mine.ollama?.title, 'Our GPU box');
  assert.equal(mine.inhouse?.dialect, 'openai');
  assert.ok(mine.claude);
  assert.ok(secretsOf(mine).includes('INHOUSE_KEY'));

  writeFileSync(join(dir, 'providers', 'bad.json'), JSON.stringify({ title: 'Bad', dialect: 'telepathy' }));
  assert.throws(() => loadProviders([join(dir, 'providers')]), /bad\.json is not a valid provider definition/);
});

test('stoxastic providers lists each provider, its place in use, and what it still needs', () => {
  const config = loadConfig(configFile({ models: { use: ['ollama', 'openai'], settings: { ollama: { model: 'qwen3-coder' } } } }), {});
  const listing = renderProviders(providers, config, {});
  const lines = listing.split('\n');
  assert.equal(lines[0], 'Model providers. In use, in order: ollama, openai');
  assert.match(lines[2] ?? '', /^ {2}1 ✓ ollama\s+anthropic\s+Ollama/);
  assert.match(lines[3] ?? '', /^ {2}2 ✗ openai\s+openai\s+OpenAI/);
  assert.match(lines[4] ?? '', /set OPENAI_API_KEY; name a model$/);
  assert.match(listing, /\n {4}✓ claude\s+native/);
});

test('the script that starts a local provider is named by where it is, so it can be run from anywhere', () => {
  const providers = loadProviders();
  for (const [name, provider] of Object.entries(providers).filter(([, provider]) => provider.serve)) {
    const { serve } = resolveRoute(name, provider, { model: 'm' }, {});
    assert.ok(isAbsolute(serve!.replaceAll("'", '')), `${name}: ${serve}`);
    assert.ok(serve!.includes(provider.serve!));
  }
  const own = { ...providers.ollama!, serve: 'tools/mine.sh' };
  assert.equal(resolveRoute('ollama', own, { model: 'm' }, {}).serve, 'tools/mine.sh', 'a script of your own is left as you named it');
});
