import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slug } from './src/slug.js';

test('slug, beyond the cases the repository tests', () => {
  assert.equal(slug('Hello,  World!'), 'hello-world');
  assert.equal(slug('  --A  b__c!! '), 'a-b-c');
  assert.equal(slug('already-fine'), 'already-fine');
  assert.equal(slug(''), '');
});
