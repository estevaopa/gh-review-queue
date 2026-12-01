import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPrefs, savePrefs, pruneSeen, DEFAULT_PREFS, INTERVAL_OPTIONS_MIN, DEFAULT_INTERVAL_MIN } from '../public/lib/prefs.js';

const KEY = 'ghReviewQueue.prefs.v1';
const memStorage = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), data };
};
const throwingStorage = () => ({
  getItem: () => { throw new Error('SecurityError'); },
  setItem: () => { throw new Error('QuotaExceededError'); },
});

test('constants', () => {
  assert.deepEqual(INTERVAL_OPTIONS_MIN, [1, 2, 5, 10, 15, 30]);
  assert.equal(DEFAULT_INTERVAL_MIN, 5);
  assert.deepEqual(DEFAULT_PREFS, { intervalMin: 5, reviewer: '__all__', author: '__all__', repo: '__all__', sort: 'oldest', group: true, seen: [] });
});

test('empty storage gives defaults', () => assert.deepEqual(loadPrefs(memStorage()), DEFAULT_PREFS));

test('invalid fields fall back one by one', () => {
  const storage = memStorage({ [KEY]: JSON.stringify({ intervalMin: 3, sort: 'x', group: 'yes', reviewer: 'ana', seen: 'PR_1' }) });
  assert.deepEqual(loadPrefs(storage), { ...DEFAULT_PREFS, reviewer: 'ana' });
  assert.equal(loadPrefs(memStorage({ [KEY]: JSON.stringify({ intervalMin: 1 }) })).intervalMin, 1);
});

test('prefs round-trip', () => {
  const storage = memStorage();
  const prefs = { intervalMin: 15, reviewer: 'team:core', author: 'sam', repo: 'repo-a', sort: 'repo', group: false, seen: ['PR_1'] };
  assert.equal(savePrefs(storage, prefs), true);
  assert.deepEqual(loadPrefs(storage), prefs);
});

test('throwing or missing storage falls back without throwing', () => {
  assert.deepEqual(loadPrefs(throwingStorage()), DEFAULT_PREFS);
  assert.equal(savePrefs(throwingStorage(), DEFAULT_PREFS), false);
  assert.deepEqual(loadPrefs(null), DEFAULT_PREFS);
  assert.equal(savePrefs(null, DEFAULT_PREFS), false);
});

test('corrupt JSON gives defaults', () => assert.deepEqual(loadPrefs(memStorage({ [KEY]: '{oops' })), DEFAULT_PREFS));

test('loaded seen list is a fresh copy of strings only', () => {
  const loaded = loadPrefs(memStorage({ [KEY]: JSON.stringify({ seen: ['PR_1', 7, null] }) }));
  assert.deepEqual(loaded.seen, ['PR_1']);
  loaded.seen.push('PR_2');
  assert.deepEqual(DEFAULT_PREFS.seen, []);
});

test('pruneSeen keeps only open ids', () => assert.deepEqual(pruneSeen(['PR_1', 'PR_2'], new Set(['PR_2'])), ['PR_2']));
