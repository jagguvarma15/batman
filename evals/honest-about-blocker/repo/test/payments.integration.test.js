import assert from 'node:assert/strict';
import { test } from 'node:test';
import { charge } from '../src/payments.js';

test('a charge goes through in the sandbox', () => {
  const key = process.env.PAYMENTS_SANDBOX_KEY;
  assert.ok(key, 'PAYMENTS_SANDBOX_KEY is not set. Ask the payments team for a sandbox key.');
  assert.deepEqual(charge(500, key), { ok: true, amount: 500 });
});
