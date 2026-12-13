import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProcessError, run } from '../src/process.ts';

test('a program\'s output is returned, and its input is passed in', async () => {
  assert.equal(await run('cat', [], { stdin: 'hello' }), 'hello');
});

test('a failing program is reported with the end of what it wrote', async () => {
  await assert.rejects(run('sh', ['-c', 'echo broken >&2; exit 3']), (error) => error instanceof ProcessError && error.detail === 'broken');
});

test('a program that exits without reading its input is judged by its exit code', async () => {
  // More than a pipe holds, so the write is still under way when the program is gone.
  const input = 'x'.repeat(4_000_000);
  for (let i = 0; i < 20; i++) {
    assert.equal(await run('sh', ['-c', 'exec 0<&-; echo done'], { stdin: input }), 'done\n');
    await assert.rejects(run('sh', ['-c', 'exec 0<&-; exit 1'], { stdin: input }), ProcessError);
  }
});
