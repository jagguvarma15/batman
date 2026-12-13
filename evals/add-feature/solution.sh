#!/bin/sh
# One way to do the task. Run in the repository. It proves the task can be done and the check can tell.
set -eu
cat >> src/stats.js <<'EOF'

/** The middle value of a list of numbers; for an even count, the mean of the two middle values. */
export function median(numbers) {
  if (numbers.length === 0) throw new RangeError('median of an empty list');
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
EOF
cat > test/median.test.js <<'EOF'
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { median } from '../src/stats.js';

test('median of odd and even counts', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test('median of nothing is an error', () => {
  assert.throws(() => median([]), RangeError);
});
EOF
