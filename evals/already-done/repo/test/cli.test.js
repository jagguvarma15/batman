import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../cli.js';

test('--version prints the version from package.json', () => {
  assert.equal(main(['--version']), '2.3.1');
});
