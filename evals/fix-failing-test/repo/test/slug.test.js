import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slug } from '../src/slug.js';

test('lowercases a single word', () => {
  assert.equal(slug('Simple'), 'simple');
});

test('joins words with single dashes', () => {
  assert.equal(slug('Hello,  World!'), 'hello-world');
});
