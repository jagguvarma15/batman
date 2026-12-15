import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Config } from '../src/config.ts';
import type { Executor } from '../src/executor/executor.ts';
import { checksFor, preflight, repoOf, type Runner } from '../src/preflight.ts';
import { ProcessError } from '../src/process.ts';

function config(github?: Partial<NonNullable<Config['sources']['github']>>, prepare?: string): Config {
  return {
    stateDir: '/tmp/none',
    concurrency: 1,
    pollSeconds: 1,
    limits: { turnMinutes: null, ticketTokens: null, dailyTokens: null },
    home: '/tmp/none',
    sandbox: { enabled: false, network: [], deny: [], write: [] },
    knowledge: { auto: true },
    proof: { checks: [], review: true, rounds: 3, checkMinutes: 15 },
    models: { use: ['claude'], settings: {}, cooldownSeconds: 300, roles: {} },
    executor: { allowedTools: [], disallowedTools: [], prepare },
    sources: {
      local: { allow: ['alice'] },
      github: github && { repo: 'acme/app', mention: '@stoxastic', allow: ['alice'], checkout: '/clone', ...github },
    },
  };
}

/** An executor with one model provider per check given, named in order. */
const executor = (...probes: Array<() => Promise<string>>): Executor => ({
  run: async () => ({ reports: [], finalText: '' }),
  probes: () => probes.map((run, index) => ({ name: `Model (${['claude', 'ollama'][index]})`, run })),
});
const loggedIn = executor(async () => 'claude · claude-opus-5-5');

/** A fake gh and git: each answer is keyed by the command line, and an Error answer is thrown. */
function runner(answers: Record<string, string | Error>): Runner & { calls: string[] } {
  const calls: string[] = [];
  const fake = async (command: string, args: string[]) => {
    const key = [command, ...args].join(' ');
    calls.push(key);
    const answer = answers[key];
    if (answer === undefined) throw new Error(`unexpected: ${key}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return Object.assign(fake, { calls });
}

const healthy = {
  'gh api repos/acme/app --jq .permissions.push': 'true\n',
  'gh api user --jq .login': 'alice\n',
  'git -C /clone remote get-url origin': 'https://github.com/acme/app.git\n',
  'git -C /clone rev-parse --abbrev-ref origin/HEAD': 'origin/main\n',
};

test('a ready setup passes every check, one line each', async () => {
  const { ok, lines } = await preflight(checksFor(config({}), loggedIn, runner(healthy)));
  assert.equal(ok, true);
  assert.deepEqual(lines, ['✓ Model (claude): claude · claude-opus-5-5', '✓ GitHub: acme/app as alice', '✓ Checkout: /clone (default branch main)']);
});

test('every failure is reported, not only the first', async () => {
  const loggedOut = executor(async () => {
    throw new Error('OAuth session expired. Log Claude Code in with: claude auth login');
  });
  const gh = new ProcessError('gh api', 'To get started with GitHub CLI, please run:  gh auth login');
  const fake = runner({ ...healthy, 'gh api repos/acme/app --jq .permissions.push': gh, 'gh api user --jq .login': gh });
  const { ok, lines } = await preflight(checksFor(config({}), loggedOut, fake));
  assert.equal(ok, false);
  assert.match(lines[0] ?? '', /^✗ Model \(claude\): OAuth session expired/);
  assert.equal(lines[1], '✗ GitHub: gh is not logged in. Log it in with: gh auth login');
  assert.match(lines[2] ?? '', /^✓ Checkout/);
});

test('an account that cannot push, or cannot see the repository, is named with the fix', async () => {
  const readOnly = runner({ ...healthy, 'gh api repos/acme/app --jq .permissions.push': 'false\n' });
  assert.deepEqual((await preflight(checksFor(config({}), loggedIn, readOnly))).lines[1], '✗ GitHub: The gh account alice cannot push to acme/app.');

  const hidden = runner({ ...healthy, 'gh api repos/acme/app --jq .permissions.push': new ProcessError('gh api', 'gh: Not Found (HTTP 404)') });
  assert.match((await preflight(checksFor(config({}), loggedIn, hidden))).lines[1] ?? '', /^✗ GitHub: acme\/app is not visible to the gh account/);
});

test('a checkout of another repository, or without a default branch, fails with the fix', async () => {
  const other = runner({ ...healthy, 'git -C /clone remote get-url origin': 'git@github.com:someone/else.git\n' });
  assert.equal((await preflight(checksFor(config({}), loggedIn, other))).lines[2], '✗ Checkout: /clone is a clone of someone/else, not acme/app.');

  const headless = runner({ ...healthy, 'git -C /clone rev-parse --abbrev-ref origin/HEAD': new ProcessError('git', 'ambiguous argument') });
  assert.match((await preflight(checksFor(config({}), loggedIn, headless))).lines[2] ?? '', /remote set-head origin --auto$/);
});

test('remote URLs of every common shape name their repository', () => {
  assert.equal(repoOf('https://github.com/acme/app.git'), 'acme/app');
  assert.equal(repoOf('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoOf('git@github.com:acme/app.git'), 'acme/app');
  assert.equal(repoOf('ssh://git@github.com/Acme/my.app.git\n'), 'Acme/my.app');
  assert.equal(repoOf('nonsense'), null);
});

test('only what the config uses is checked', async () => {
  const fake = runner(healthy);
  assert.deepEqual((await preflight(checksFor(config(), loggedIn, fake))).lines, ['✓ Model (claude): claude · claude-opus-5-5']);
  // A prepare command replaces the worktree, so the checkout is left alone.
  assert.deepEqual(
    checksFor(config({}, 'make-checkout'), loggedIn, fake).map((check) => check.name),
    ['Model (claude)', 'GitHub'],
  );
  assert.deepEqual(fake.calls, []);
});

test('one working model provider is enough to start; with none, stoXastic does not start', async () => {
  const down = async () => {
    throw new Error('Failed to authenticate');
  };
  const one = await preflight(checksFor(config(), executor(down, async () => 'ollama · qwen3-coder at http://localhost:11434')));
  assert.equal(one.ok, true);
  assert.deepEqual(one.lines, ['✗ Model (claude): Failed to authenticate', '✓ Model (ollama): ollama · qwen3-coder at http://localhost:11434']);

  const none = await preflight(checksFor(config(), executor(down, down)));
  assert.equal(none.ok, false);
});

test('a working model provider does not excuse a failing check of another kind', async () => {
  const gh = new ProcessError('gh api', 'gh: Not Found (HTTP 404)');
  const fake = runner({ ...healthy, 'gh api repos/acme/app --jq .permissions.push': gh });
  assert.equal((await preflight(checksFor(config({}), loggedIn, fake))).ok, false);
});
