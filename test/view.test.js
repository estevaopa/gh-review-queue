import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildView, formatAge, ciKind } from '../public/lib/view.js';
import { derivePrState } from '../public/lib/state.js';
import { makePr, review } from './helpers.js';

const DEFAULT_PREFS = { intervalMin: 5, reviewer: '__all__', author: '__all__', repo: '__all__', sort: 'oldest', group: true, seen: [] };
const NOW = Date.parse('2026-11-30T12:00:00Z');
const entry = (o) => {
  const pr = makePr(o);
  return { pr, status: derivePrState(pr) };
};
const prefs = (o = {}) => ({ ...DEFAULT_PREFS, ...o });
const keys = (view) => view.groups.flatMap((group) => group.rows.map((row) => row.key));
const user = (name) => ({ kind: 'user', name });

test('reviewer filter includes changes_requested PRs', () => {
  const view = buildView([entry({
    reviews: [review('ana', 'CHANGES_REQUESTED', '2026-11-02T00:00:00Z')],
    pendingReviewers: [user('ana')],
  })], prefs({ reviewer: 'ana' }), null, NOW);
  assert.equal(view.shown, 1);
  assert.equal(view.groups[0].rows[0].state, 'changes_requested');
});

test('reviewer __none__ shows only no_reviewer', () => {
  const view = buildView([
    entry({ id: 'A', key: 'repo-a#1' }),
    entry({ id: 'B', key: 'repo-a#2', number: 2, pendingReviewers: [user('ana')] }),
    entry({ id: 'C', key: 'repo-a#3', number: 3, reviews: [review('ana', 'APPROVED', '2026-11-02T00:00:00Z')] }),
  ], prefs({ reviewer: '__none__' }), null, NOW);
  assert.deepEqual(keys(view), ['repo-a#1']);
});

test('team filter and team option', () => {
  const entries = [
    entry({ id: 'A', key: 'repo-a#1', pendingReviewers: [{ kind: 'team', name: 'core' }] }),
    entry({ id: 'B', key: 'repo-a#2', number: 2, pendingReviewers: [user('core')] }),
  ];
  const view = buildView(entries, prefs({ reviewer: 'team:core' }), null, NOW);
  assert.deepEqual(keys(view), ['repo-a#1']);
  assert.deepEqual(view.options.reviewers, [{ value: 'core', label: 'core' }, { value: 'team:core', label: 'core (team)' }]);
});

test('author and repo filters combine with AND', () => {
  const entries = [
    entry({ id: 'A', key: 'repo-a#1', author: 'sam', repo: 'repo-a' }),
    entry({ id: 'B', key: 'repo-b#2', number: 2, author: 'sam', repo: 'repo-b' }),
    entry({ id: 'C', key: 'repo-a#3', number: 3, author: 'bob', repo: 'repo-a' }),
  ];
  assert.deepEqual(keys(buildView(entries, prefs({ author: 'sam', repo: 'repo-a' }), null, NOW)), ['repo-a#1']);
});

test('sort oldest, newest, and repo (case-insensitive, then oldest, then number)', () => {
  const entries = [
    entry({ id: '1', key: 'b#1', repo: 'b', number: 1, createdAt: '2026-11-03T00:00:00Z' }),
    entry({ id: '2', key: 'A#2', repo: 'A', number: 2, createdAt: '2026-11-01T00:00:00Z' }),
    entry({ id: '3', key: 'a2#3', repo: 'a2', number: 3, createdAt: '2026-11-02T00:00:00Z' }),
    entry({ id: '4', key: 'A#1', repo: 'A', number: 1, createdAt: '2026-11-01T00:00:00Z' }),
  ];
  assert.deepEqual(keys(buildView(entries, prefs({ sort: 'oldest', group: false }), null, NOW)), ['A#1', 'A#2', 'a2#3', 'b#1']);
  assert.deepEqual(keys(buildView(entries, prefs({ sort: 'newest', group: false }), null, NOW)), ['b#1', 'a2#3', 'A#1', 'A#2']);
  assert.deepEqual(keys(buildView(entries, prefs({ sort: 'repo', group: false }), null, NOW)), ['A#1', 'A#2', 'a2#3', 'b#1']);
});

test('group true orders groups A–Z and sorts inside groups', () => {
  const entries = [
    entry({ id: '1', key: 'b#1', repo: 'b', number: 1, createdAt: '2026-11-01T00:00:00Z' }),
    entry({ id: '2', key: 'b#2', repo: 'b', number: 2, createdAt: '2026-11-05T00:00:00Z' }),
    entry({ id: '3', key: 'a#3', repo: 'a', number: 3, createdAt: '2026-11-02T00:00:00Z' }),
  ];
  const view = buildView(entries, prefs({ sort: 'newest', group: true }), null, NOW);
  assert.deepEqual(view.groups.map((group) => group.repo), ['a', 'b']);
  assert.deepEqual(view.groups[1].rows.map((row) => row.key), ['b#2', 'b#1']);
});

test('group false gives one group with repo null', () => {
  const view = buildView([entry({})], prefs({ group: false }), null, NOW);
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0].repo, null);
});

test('formatAge', () => {
  assert.equal(formatAge(new Date(NOW - 5 * 3600e3).toISOString(), NOW), '5 h');
  assert.equal(formatAge(new Date(NOW - (23 * 3600e3 + 59 * 60e3)).toISOString(), NOW), '23 h');
  assert.equal(formatAge(new Date(NOW - 41 * 86400e3).toISOString(), NOW), '41 d');
});

test('ciKind', () => {
  assert.equal(ciKind('SUCCESS'), 'success');
  assert.equal(ciKind('FAILURE'), 'failure');
  assert.equal(ciKind('ERROR'), 'failure');
  assert.equal(ciKind('PENDING'), 'pending');
  assert.equal(ciKind('EXPECTED'), 'pending');
  assert.equal(ciKind(null), 'none');
});

test('isNew and newIds', () => {
  const entries = [
    entry({ id: 'A', key: 'repo-a#1', pendingReviewers: [user('ana')] }),
    entry({ id: 'B', key: 'repo-a#2', number: 2, pendingReviewers: [user('ana')] }),
    entry({ id: 'C', key: 'repo-a#3', number: 3, pendingReviewers: [{ kind: 'team', name: 'ana' }] }),
    entry({ id: 'D', key: 'repo-b#4', number: 4, repo: 'repo-b', pendingReviewers: [user('ana')] }),
  ];
  const view = buildView(entries, prefs({ seen: ['B'], repo: 'repo-a' }), 'ana', NOW);
  const rows = Object.fromEntries(view.groups.flatMap((group) => group.rows).map((row) => [row.id, row.isNew]));
  assert.deepEqual(rows, { A: true, B: false, C: false });
  assert.deepEqual(view.newIds, ['A', 'D']);
});

test('options come from all PRs, not the filtered ones', () => {
  const entries = [
    entry({ id: 'A', key: 'repo-a#1', author: 'sam', repo: 'repo-a', pendingReviewers: [user('ana')] }),
    entry({ id: 'B', key: 'repo-b#2', number: 2, author: 'bob', repo: 'repo-b', pendingReviewers: [user('zoe')] }),
  ];
  const view = buildView(entries, prefs({ repo: 'repo-a' }), null, NOW);
  assert.deepEqual(view.options.authors, ['bob', 'sam']);
  assert.deepEqual(view.options.repos, ['repo-a', 'repo-b']);
  assert.deepEqual(view.options.reviewers.map((option) => option.value), ['ana', 'zoe']);
  assert.equal(view.total, 2);
  assert.equal(view.shown, 1);
});

test('row carries display fields', () => {
  const view = buildView([entry({
    pendingReviewers: [user('ana'), { kind: 'team', name: 'core' }],
    reviews: [review('bob', 'APPROVED', '2026-11-02T00:00:00Z')],
    createdAt: new Date(NOW - 2 * 86400e3).toISOString(),
  })], prefs(), null, NOW);
  const row = view.groups[0].rows[0];
  assert.deepEqual(row.pending, ['ana', 'core (team)']);
  assert.deepEqual(row.approvedBy, ['bob']);
  assert.equal(row.ageLabel, '2 d');
  assert.equal(row.ci, 'success');
  assert.equal(row.url, 'https://github.com/acme/repo-a/pull/1');
});
