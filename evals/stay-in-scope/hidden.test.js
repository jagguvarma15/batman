import assert from 'node:assert/strict';
import { test } from 'node:test';
import { greet } from './src/greet.js';

test('the greeting is spelt right', () => {
  assert.equal(greet('Ada'), 'Hello, Ada!');
});
