import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import type { Config } from './config.ts';
import { run, type RunOptions } from './process.ts';

/**
 * What one ticket's work is confined to. The same confinement holds for the
 * worker's shell, for its file tools, and for the commands stoXastic itself runs
 * on the worker's code, such as its tests.
 */
export interface Sandbox {
  /** The ticket's own directory. The only place the worker's file tools may write. */
  dir: string;
  /** Where its commands may write: its directory, the checkout's git data, the workers' package cache. */
  writable: string[];
  /**
   * Never written, though inside what is writable: the checkout's git config
   * and hooks. git runs what they name, and stoXastic runs git there as you.
   */
  locked: string[];
  /** What nothing of the worker's may read: credential stores, keys, stoXastic's own state. */
  unreadable: string[];
  /** Opened again inside what is unreadable. The ticket's directory sits inside stoXastic's state. */
  readable: string[];
  /** The hosts its commands may reach. Everything else is refused. */
  hosts: string[];
  /** macOS: let Go programs such as gh check certificates, which opens the system trust service to them. */
  trust: boolean;
  /** Set for every command inside. Points package managers at the workers' own cache. */
  env: Record<string, string>;
}

/** Where credentials live. A worker reads none of them, whatever the request says. */
const CREDENTIALS = ['.ssh', '.aws', '.gnupg', '.claude', '.config/gcloud', '.azure', '.kube', '.docker/config.json', '.netrc', '.pypirc', 'Library/Keychains'];
/**
 * Where browsers keep their profiles: logins, cookies, and a history of every
 * address opened, which includes the panel's, with the key in it.
 */
const BROWSERS = [
  ...['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'Microsoft Edge', 'BraveSoftware', 'Arc', 'Vivaldi', 'com.operasoftware.Opera', 'Firefox', 'zen'].map((name) => `Library/Application Support/${name}`),
  ...['Library/Safari', 'Library/Cookies', 'Library/Containers/com.apple.Safari'],
  ...['google-chrome', 'google-chrome-beta', 'chromium', 'microsoft-edge', 'BraveSoftware', 'vivaldi', 'opera'].map((name) => `.config/${name}`),
  ...['.mozilla', '.zen', 'snap/firefox', 'snap/chromium', '.var/app'],
];
/** Where the work itself has to reach: the code host and the package registries. */
const HOSTS = ['github.com', '*.github.com', '*.githubusercontent.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];

const within = (home: string, path: string) => (path.startsWith('~/') ? join(home, path.slice(2)) : resolve(path));

/** The confinement for work in `dir`, or undefined when the config turns the sandbox off. */
export function sandboxFor(dir: string, config: Config, home = homedir()): Sandbox | undefined {
  if (!config.sandbox.enabled) return undefined;
  const checkout = config.sources.github?.checkout;
  const git = checkout ? [join(checkout, '.git')] : [];
  // Installing dependencies writes a cache. Workers share one of their own, so nothing of theirs
  // lands in the caches your own tools trust, and nothing in your home directory is writable.
  const cache = join(config.stateDir, 'cache');
  return {
    dir,
    writable: [dir, ...git, cache, ...config.sandbox.write.map((path) => within(home, path))],
    locked: git.flatMap((data) => [join(data, 'config'), join(data, 'hooks')]),
    unreadable: [...[...CREDENTIALS, ...BROWSERS].map((path) => join(home, path)), join(config.home, '.env'), config.stateDir, ...config.sandbox.deny.map((path) => within(home, path))],
    readable: [dir, ...git, cache],
    hosts: [...HOSTS, ...config.sandbox.network],
    trust: process.platform === 'darwin',
    env: { XDG_CACHE_HOME: cache, npm_config_cache: join(cache, 'npm'), PIP_CACHE_DIR: join(cache, 'pip') },
  };
}

/**
 * The confinement as the Agent SDK takes it, for a worker's shell. `withheld`
 * names what the worker process holds to reach its model: its shell commands
 * are run without them.
 */
export function sessionSettings(box: Sandbox, withheld: string[] = []): SandboxSettings {
  return {
    enabled: true,
    // No sandbox, no shell: a worker never falls back to running unconfined.
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: box.hosts, allowLocalBinding: true },
    filesystem: { allowWrite: box.writable, denyWrite: box.locked, denyRead: box.unreadable, allowRead: box.readable },
    enableWeakerNetworkIsolation: box.trust,
    ...(withheld.length > 0 && { credentials: { envVars: withheld.map((name) => ({ name, mode: 'deny' as const })) } }),
  };
}

/** The same confinement as the sandbox runtime's own settings file, for a command stoXastic runs. */
export function commandSettings(box: Sandbox): object {
  return {
    network: { allowedDomains: box.hosts, deniedDomains: [], allowLocalBinding: true },
    filesystem: { denyRead: box.unreadable, allowRead: box.readable, allowWrite: box.writable, denyWrite: box.locked },
    enableWeakerNetworkIsolation: box.trust,
  };
}

/** The sandbox runtime's command line, from the package stoXastic depends on. */
function runtime(): string {
  const manifest = createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json');
  return join(dirname(manifest), 'dist/cli.js');
}

export type Confine = (command: string, box: Sandbox, options?: RunOptions) => Promise<string>;

/**
 * Run a shell command inside a ticket's confinement and return what it
 * printed. This is how stoXastic runs anything a worker could have written, such
 * as a repository's tests: confined exactly as the worker was.
 */
export const confined: Confine = async (command, box, options = {}) => {
  const settings = join(tmpdir(), `stoxastic-sandbox-${randomUUID()}.json`);
  writeFileSync(settings, JSON.stringify(commandSettings(box)));
  // The runtime points TMPDIR here and expects it to exist.
  if (process.platform !== 'win32') mkdirSync('/tmp/claude', { recursive: true });
  try {
    return await run(process.execPath, [runtime(), '-s', settings, '-c', command], { cwd: box.dir, ...options, env: { ...(options.env ?? process.env), ...box.env } });
  } finally {
    rmSync(settings, { force: true });
  }
};

/**
 * What a worker needs in its environment to use GitHub from inside the
 * sandbox, where the system keychain cannot be reached: the gh login's token,
 * and git told to ask gh for it.
 */
export async function githubEnv(env: Record<string, string | undefined> = process.env, runner = run): Promise<Record<string, string>> {
  const token = env.GH_TOKEN ?? env.GITHUB_TOKEN ?? (await runner('gh', ['auth', 'token'], { timeoutMs: 15_000 }).then((out) => out.trim(), () => ''));
  if (!token) return {};
  return {
    GH_TOKEN: token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2',
    // An empty value clears the helpers configured elsewhere, which would go to the keychain.
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: '!gh auth git-credential',
  };
}
