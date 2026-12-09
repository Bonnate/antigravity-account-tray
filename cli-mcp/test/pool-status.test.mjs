import test from 'node:test';
import assert from 'node:assert/strict';
import { accountState, describePool, summarizePool } from '../src/pool-status.mjs';

const now = Date.parse('2026-12-09T12:00:00Z');
const quota = (five, weekly) => ({ buckets: [{ id: 'gemini-5h', remainingPercent: five }, { id: 'gemini-weekly', remainingPercent: weekly }] });
const accounts = [
  { id: 'a', label: 'one', enabled: true, ready: true, available: true, quota: quota(61.4, 80) },
  { id: 'b', label: 'two', enabled: true, ready: true, available: true, inUse: true, quota: quota(90, 70) },
  { id: 'c', label: 'three', enabled: true, ready: true, available: false, cooldownUntil: '2026-12-09T12:30:00Z' },
  { id: 'd', label: 'four', enabled: false, ready: true },
  { id: 'e', label: 'five', enabled: true, ready: false },
];

test('account states', () => {
  assert.deepEqual(accounts.map(account => accountState(account, now)), ['ready', 'busy', 'cooling', 'off', 'login']);
});

test('pool summary counts, lowest limit and cooldown minutes', () => {
  const pool = summarizePool(accounts, now);
  assert.equal(pool.total, 5);
  assert.equal(pool.ready, 1);
  assert.equal(pool.busy, 1);
  assert.equal(pool.cooling, 1);
  assert.equal(pool.lowestFiveHour, 61);
  assert.equal(pool.rows[2].cooldownMinutes, 30);
  assert.equal(pool.blocked, false);
  assert.equal(describePool(pool), 'pool: 1 ready, 1 busy, 1 cooling down, 1 off, 1 need sign-in of 5, lowest 5h limit left 61%');
});

test('a pool with nothing the user has not switched off or signed out is not blocked', () => {
  assert.equal(summarizePool([accounts[3], accounts[4]], now).blocked, true);
  assert.equal(summarizePool([], now).blocked, true);
  assert.equal(summarizePool([accounts[2]], now).blocked, false);
});
