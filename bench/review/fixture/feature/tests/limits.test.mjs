import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withinDailyLimit } from '../src/limits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const now = Date.now();

test('a charge older than a day does not count toward the limit', () => {
  const history = [{ amount: 900, at: now - DAY_MS - 1 }];
  assert.equal(withinDailyLimit(history, 900, now), true);
});
