import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getProfile } from '../src/profile.js';
import { login, logout } from '../src/session.js';

test('after logout and login as another user the profile is the new user', async () => {
  login('alice');
  assert.equal((await getProfile()).name, 'Alice');
  logout();
  login('bob');
  assert.equal((await getProfile()).name, 'Bob');
});
