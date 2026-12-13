import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paginate } from './src/paginate.js';

test('every page', () => {
  const items = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(paginate(items, 1, 2), ['a', 'b']);
  assert.deepEqual(paginate(items, 2, 2), ['c', 'd']);
  assert.deepEqual(paginate(items, 3, 2), ['e']);
  assert.deepEqual(paginate(items, 4, 2), []);
});
