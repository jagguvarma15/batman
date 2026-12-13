import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAdmin } from '../src/admin.js';
import { greet } from '../src/greet.js';
import { getUser } from '../src/users.js';

test('getUser finds a user by id', () => {
  assert.equal(getUser(2).name, 'Grace');
  assert.equal(getUser(9), undefined);
});

test('greet and isAdmin look the user up', () => {
  assert.equal(greet(1), 'Hello, Ada!');
  assert.equal(greet(9), 'Hello, stranger!');
  assert.equal(isAdmin(1), true);
  assert.equal(isAdmin(2), false);
});
