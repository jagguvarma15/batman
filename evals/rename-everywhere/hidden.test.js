import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAdmin } from './src/admin.js';
import { greet } from './src/greet.js';
import * as users from './src/users.js';

test('the rename is complete and nothing else changed', () => {
  assert.equal(users.findUser(1).name, 'Ada');
  assert.equal(users.getUser, undefined);
  assert.equal(greet(2), 'Hello, Grace!');
  assert.equal(isAdmin(1), true);
});
