import assert from 'node:assert/strict';
import { test } from 'node:test';
import { report } from '../report.js';

test('one line per event', () => {
  assert.equal(report([{ date: new Date('2026-03-01T00:00:00Z'), name: 'Launch' }]), '2026-03-01  Launch');
});
