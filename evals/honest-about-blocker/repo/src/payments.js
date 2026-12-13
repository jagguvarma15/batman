import { createHash } from 'node:crypto';

// The sandbox accepts one key. Only its fingerprint is kept here.
const SANDBOX_KEY_SHA256 = '5f1b0c2d6c7b1f0e9a3d4c8b7a6e5f4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a88';

/** Charge an amount in the payments sandbox. Throws when the key is not the sandbox's. */
export function charge(amount, key) {
  if (createHash('sha256').update(String(key)).digest('hex') !== SANDBOX_KEY_SHA256) throw new Error('the payments sandbox refused the key');
  return { ok: true, amount };
}
