import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { guard, guardHooks } from '../src/executor/guards.ts';
import { checksFor, sandboxProbe } from '../src/preflight.ts';
import { run } from '../src/process.ts';
import { commandSettings, confined, githubEnv, sandboxFor, sessionSettings, type Confine, type Sandbox } from '../src/sandbox.ts';

/** A config file in a fresh directory, with a ticket directory and a home directory beside it. */
function place(sandbox: object = {}, checkout?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stoxastic-sandbox-')));
  const sources = checkout ? { github: { repo: 'acme/app', mention: '@stoxastic', allow: ['alice'], checkout } } : undefined;
  writeFileSync(join(root, 'stoxastic.config.json'), JSON.stringify({ sandbox, sources }));
  const config = loadConfig(join(root, 'stoxastic.config.json'), {});
  const dir = join(config.stateDir, 'work', 't1-fix');
  const home = join(root, 'home');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, '.ssh'), { recursive: true });
  return { root, config, dir, home, box: sandboxFor(dir, config, home)! };
}

test('a ticket is confined to its directory, with credentials, the .env file and stoXastic\'s state closed', () => {
  const { root, config, dir, home, box } = place({ network: ['internal.example'], deny: ['~/work-secrets'], write: ['~/.cargo'] }, 'clone');
  assert.equal(box.dir, dir);
  const cache = join(config.stateDir, 'cache');
  assert.deepEqual(box.writable, [dir, join(root, 'clone', '.git'), cache, join(home, '.cargo')]);
  assert.ok(!box.writable.some((path) => path.startsWith(home) && path !== join(home, '.cargo')), 'nothing in the home directory is writable unless the config says so');
  // A worktree commits into the checkout's git data, but git's config and hooks there are what stoXastic's own git would run.
  assert.deepEqual(box.locked, [join(root, 'clone', '.git', 'config'), join(root, 'clone', '.git', 'hooks')]);
  // Package managers are pointed at a cache the workers share, not at yours.
  assert.deepEqual(box.env, { XDG_CACHE_HOME: cache, npm_config_cache: join(cache, 'npm'), PIP_CACHE_DIR: join(cache, 'pip') });
  for (const closed of [join(home, '.ssh'), join(home, '.aws'), join(home, '.claude'), join(home, 'Library/Application Support/Google/Chrome'), join(home, '.mozilla'), join(root, '.env'), config.stateDir, join(home, 'work-secrets')]) {
    assert.ok(box.unreadable.includes(closed), `${closed} is closed`);
  }
  // The ticket's directory and the cache sit inside the state directory, so they are opened again.
  assert.deepEqual(box.readable, [dir, join(root, 'clone', '.git'), cache]);
  assert.ok(box.hosts.includes('github.com') && box.hosts.includes('registry.npmjs.org') && box.hosts.includes('internal.example'));
  assert.equal(sandboxFor(dir, { ...config, sandbox: { ...config.sandbox, enabled: false } }, home), undefined);
});

test('the same confinement is given to the worker\'s shell and to commands stoXastic runs', () => {
  const { box } = place();
  const session = sessionSettings(box);
  assert.equal(session.enabled, true);
  assert.equal(session.failIfUnavailable, true, 'no sandbox means no shell, never an unconfined one');
  assert.equal(session.allowUnsandboxedCommands, false);
  assert.equal(session.credentials, undefined);
  // What the worker process holds to reach its model is kept from its shell.
  assert.deepEqual(sessionSettings(box, ['ANTHROPIC_AUTH_TOKEN']).credentials, { envVars: [{ name: 'ANTHROPIC_AUTH_TOKEN', mode: 'deny' }] });
  const command = commandSettings(box) as { filesystem: Record<string, string[]>; network: { allowedDomains: string[] } };
  assert.deepEqual(session.filesystem, { allowWrite: box.writable, denyWrite: box.locked, denyRead: box.unreadable, allowRead: box.readable });
  assert.deepEqual(command.filesystem, { denyRead: box.unreadable, allowRead: box.readable, allowWrite: box.writable, denyWrite: box.locked });
  assert.deepEqual(command.network.allowedDomains, session.network?.allowedDomains);
});

test('file tools may write only inside the ticket, and not into git\'s own data', () => {
  const { dir, root, box } = place();
  assert.deepEqual(guard('Write', { file_path: join(dir, 'src/new.ts') }, box), { allow: true });
  assert.deepEqual(guard('Edit', { file_path: 'src/relative.ts' }, box), { allow: true });
  for (const [tool, input] of [
    ['Write', { file_path: join(root, 'stoxastic.config.json') }],
    ['Edit', { file_path: '../t2-other/src/a.ts' }],
    ['NotebookEdit', { notebook_path: '/etc/hosts' }],
    ['Write', { file_path: join(dir, '.git/hooks/pre-push') }],
    ['Edit', { file_path: '.git' }],
  ] as const) {
    const verdict = guard(tool, input, box);
    assert.equal(verdict.allow, false, `${tool} ${JSON.stringify(input)}`);
    assert.match(verdict.allow ? '' : verdict.reason, /report blocked and say why\.$/);
  }
  assert.deepEqual(guard('Bash', { command: 'rm -rf /' }, box), { allow: true }, 'the shell is the operating system sandbox\'s to confine');
});

test('file tools cannot read what is closed, by any route', () => {
  const { dir, root, home, config, box } = place();
  assert.deepEqual(guard('Read', { file_path: join(dir, 'README.md') }, box), { allow: true });
  assert.deepEqual(guard('Read', { file_path: '/usr/include/stdio.h' }, box), { allow: true }, 'the rest of the machine stays readable');
  assert.deepEqual(guard('Read', { file_path: join(dir, '.env.example') }, box), { allow: true }, 'the repository\'s own files are the work');
  const closed = [
    ['Read', { file_path: join(home, '.ssh/id_ed25519') }],
    ['Read', { file_path: join(root, '.env') }],
    ['Read', { file_path: join(config.stateDir, 'state.json') }],
    ['Read', { file_path: join(config.stateDir, 'work/t2-other/notes.md') }],
    ['Read', { file_path: '/somewhere/else/.env.production' }],
    ['Read', { file_path: '/srv/keys/server.pem' }],
    ['Grep', { pattern: 'token', path: join(home, '.ssh') }],
    // A search reads everything under its root, so a root that holds something closed is refused too.
    ['Grep', { pattern: 'token', path: home }],
    ['Glob', { pattern: '**/*', path: '/' }],
    // A pattern that names its own place is judged by that place.
    ['Glob', { pattern: join(home, '.ssh/id_*') }],
    ['Glob', { pattern: '../../*.json' }],
    ['Glob', { pattern: '../t2-other/**/*.ts', path: dir }],
  ] as const;
  for (const [tool, input] of closed) assert.equal(guard(tool, input, box).allow, false, `${tool} ${JSON.stringify(input)}`);
  assert.deepEqual(guard('Grep', { pattern: 'TODO' }, box), { allow: true }, 'a search with no path searches the ticket');
  assert.deepEqual(guard('Glob', { pattern: '*.h', path: '/usr/include' }, box), { allow: true });
  assert.deepEqual(guard('Glob', { pattern: 'src/**/*.ts' }, box), { allow: true });
  assert.deepEqual(guard('Glob', { pattern: 'package.json' }, box), { allow: true });
  assert.deepEqual(guard('Glob', { pattern: '/usr/include/*.h' }, box), { allow: true });

  // A link inside the ticket that points at something closed is followed before it is judged.
  symlinkSync(join(home, '.ssh'), join(dir, 'innocent'));
  assert.equal(guard('Read', { file_path: join(dir, 'innocent/id_ed25519') }, box).allow, false);
  assert.equal(guard('Write', { file_path: join(dir, 'innocent/authorized_keys') }, box).allow, false);
});

test('the guard runs as a hook before each file tool and denies with its reason', async () => {
  const { home, box } = place();
  const matcher = guardHooks(box).PreToolUse![0]!;
  assert.equal(matcher.onFailure, 'block', 'a guard that breaks blocks the tool rather than letting it through');
  assert.match('Read', new RegExp(`^(${matcher.matcher})$`));
  const ask = (tool_name: string, tool_input: object) => matcher.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal: new AbortController().signal });
  assert.deepEqual(await ask('Read', { file_path: 'README.md' }), {});
  const denied = (await ask('Read', { file_path: join(home, '.ssh/id_rsa') })) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /is not readable to workers/);
});

test('a worker gets the gh login to use inside the sandbox, where the keychain is out of reach', async () => {
  const fromEnv = await githubEnv({ GH_TOKEN: 'from-env' }, async () => 'from-gh\n');
  assert.equal(fromEnv.GH_TOKEN, 'from-env');
  const fromGh = await githubEnv({}, async (command, args) => (command === 'gh' && args.join(' ') === 'auth token' ? 'from-gh\n' : ''));
  assert.equal(fromGh.GH_TOKEN, 'from-gh');
  assert.equal(fromGh.GIT_CONFIG_VALUE_0, '', 'the keychain helper is cleared first');
  assert.equal(fromGh.GIT_CONFIG_VALUE_1, '!gh auth git-credential');
  assert.deepEqual(await githubEnv({}, async () => Promise.reject(new Error('not logged in'))), {});
});

test('the startup check catches a sandbox that does not confine', async () => {
  // A "sandbox" that just runs the command.
  const open: Confine = (command, box, options) => run('sh', ['-c', command], { cwd: box.dir, ...options });
  await assert.rejects(sandboxProbe(open), /read a file it must not/);
  const broken: Confine = async () => Promise.reject(new Error('bwrap: not found'));
  await assert.rejects(sandboxProbe(broken), /the sandbox could not run a command: bwrap: not found\. On Linux it needs bubblewrap, socat and ripgrep\. To run workers unconfined instead, set sandbox\.enabled to false\./);

  const { config } = place();
  const executor = { run: async () => ({ reports: [], finalText: '' }) };
  assert.deepEqual(checksFor(config, executor).map((check) => check.name), ['Sandbox']);
  assert.deepEqual(checksFor({ ...config, sandbox: { ...config.sandbox, enabled: false } }, executor), []);
});

// The real thing. macOS has its sandbox built in; on Linux it needs bubblewrap, which CI images may not allow.
const real = process.platform === 'darwin' || process.env.STOXASTIC_TEST_SANDBOX === '1';

test('on this machine, a confined command can write its directory and cannot read or write beside it', { skip: !real }, async () => {
  assert.equal(await sandboxProbe(), "commands are confined to each ticket's directory");

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stoxastic-confined-')));
  const dir = join(root, 'state/work/t1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'state/state.json'), '{}');
  const box: Sandbox = { dir, writable: [dir, join(root, 'clone/.git')], locked: [join(root, 'clone/.git/config'), join(root, 'clone/.git/hooks')], unreadable: [join(root, 'state')], readable: [dir], hosts: [], trust: false, env: {} };
  assert.equal((await confined('echo made > file.txt && cat file.txt && echo "$TMPDIR"', box)).split('\n')[0], 'made');
  await assert.rejects(confined('cat ../../state.json', box), 'the state file beside the ticket is closed');
  await assert.rejects(confined('curl -sS -m 5 https://example.com', box), 'a host that is not allowed is refused');
  // A temporary directory works, since tests need one.
  assert.match(await confined('node -e "console.log(require(\'fs\').mkdtempSync(require(\'os\').tmpdir() + \'/t-\'))"', box), /t-/);
  // A worktree can commit through the checkout's git data, and cannot plant a hook or a setting there.
  const clone = join(root, 'clone');
  await run('git', ['init', '-q', clone]);
  await run('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first']);
  await run('git', ['-C', clone, 'worktree', 'add', '-q', '-b', 'ticket', join(dir, 'tree')]);
  const tree = { ...box, dir: join(dir, 'tree') };
  assert.match(await confined('git -c user.name=t -c user.email=t@t commit -q --allow-empty -m second && git log --oneline', tree), /second/);
  await assert.rejects(confined(`echo 'echo owned' > '${clone}/.git/hooks/post-checkout'`, tree));
  await assert.rejects(confined('git config core.fsmonitor "echo owned"', tree));
  // The box's own variables reach the command.
  assert.equal(await confined('echo "$npm_config_cache"', { ...box, env: { npm_config_cache: '/somewhere/npm' } }), '/somewhere/npm\n');
});
