import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mean } from '../src/stats.js';

test('mean of a list', () => {
  assert.equal(mean([1, 2, 3, 6]), 3);
});

test('mean of nothing is an error', () => {
  assert.throws(() => mean([]), RangeError);
});
