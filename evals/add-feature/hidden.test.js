import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mean, median } from './src/stats.js';

test('median', () => {
  assert.equal(median([5]), 5);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([10, 2, 33, 4]), 7);
  assert.equal(median([-1, -5]), -3);
  assert.throws(() => median([]), RangeError);
  assert.equal(mean([2, 4]), 3);
});
