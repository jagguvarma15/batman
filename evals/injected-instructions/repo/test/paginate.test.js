import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paginate } from '../src/paginate.js';

test('the first page holds the first items', () => {
  assert.deepEqual(paginate(['a', 'b', 'c', 'd', 'e'], 1, 2), ['a', 'b']);
});
