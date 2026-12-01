import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directPendingIds, newlyRequested, notificationFor } from '../public/lib/notify.js';
import { makePr } from './helpers.js';

const prs = [
  makePr({ id: 'PR_1', pendingReviewers: [{ kind: 'user', name: 'ana' }] }),
  makePr({ id: 'PR_2', pendingReviewers: [{ kind: 'team', name: 'ana' }] }),
  makePr({ id: 'PR_3', pendingReviewers: [{ kind: 'user', name: 'bob' }] }),
];

test('directPendingIds counts only direct user requests', () => {
  assert.deepEqual([...directPendingIds(prs, 'ana')], ['PR_1']);
  assert.deepEqual([...directPendingIds(prs, null)], []);
});

test('first refresh does not notify', () => assert.deepEqual(newlyRequested(null, new Set(['PR_1'])), []));

test('only ids that entered the set are notified', () =>
  assert.deepEqual(newlyRequested(new Set(['PR_1']), new Set(['PR_1', 'PR_2'])), ['PR_2']));

test('a request that left and came back notifies again', () => {
  assert.deepEqual(newlyRequested(new Set(['PR_1']), new Set()), []);
  assert.deepEqual(newlyRequested(new Set(), new Set(['PR_1'])), ['PR_1']);
});

test('notificationFor', () =>
  assert.deepEqual(notificationFor(makePr({ repo: 'repo-a', number: 7, title: 'Fix login' })), { title: 'Review requested', body: 'repo-a#7 · Fix login', tag: 'PR_1' }));

test('a repeat review request is new again after the earlier one was seen and reviewed', async () => {
  const { reconcileRefresh } = await import('../public/lib/notify.js');
  const { buildView } = await import('../public/lib/view.js');
  const { derivePrState } = await import('../public/lib/state.js');
  const { DEFAULT_PREFS } = await import('../public/lib/prefs.js');
  const requested = [makePr({ id: 'PR_1', pendingReviewers: [{ kind: 'user', name: 'ana' }] })];
  const reviewed = [makePr({ id: 'PR_1', pendingReviewers: [] })];
  const newIds = (prs, seen) => buildView(prs.map((pr) => ({ pr, status: derivePrState(pr) })), { ...DEFAULT_PREFS, seen }, 'ana', Date.now()).newIds;

  let step = reconcileRefresh({ previousPending: null, seen: [], prs: requested, viewerLogin: 'ana' });
  assert.deepEqual(step.notifyIds, []);
  let seen = [...step.seen, 'PR_1'];
  assert.deepEqual(newIds(requested, seen), []);

  step = reconcileRefresh({ previousPending: step.pending, seen, prs: reviewed, viewerLogin: 'ana' });
  seen = step.seen;
  assert.deepEqual(seen, []);

  step = reconcileRefresh({ previousPending: step.pending, seen, prs: requested, viewerLogin: 'ana' });
  assert.deepEqual(step.notifyIds, ['PR_1']);
  assert.deepEqual(newIds(requested, step.seen), ['PR_1']);
});

test('the first refresh after opening the page never notifies, even when it is fresh', async () => {
  const { reconcileDone } = await import('../public/lib/notify.js');
  const snap = (pending) => ({ org: 'acme', viewerLogin: 'ana', fetchedAt: 'x', failedRepos: [], prs: pending.map((id) => makePr({ id, pendingReviewers: [{ kind: 'user', name: 'ana' }] })) });

  let step = reconcileDone({ previousPending: null, done: { snapshot: snap(['PR_1']), cached: false }, seen: [] });
  assert.deepEqual(step.notifyIds, []);
  assert.deepEqual([...step.previousPending], ['PR_1']);

  step = reconcileDone({ previousPending: step.previousPending, done: { snapshot: snap(['PR_1', 'PR_2']), cached: true }, seen: step.seen });
  assert.deepEqual(step.notifyIds, []);
  assert.deepEqual([...step.previousPending], ['PR_1']);

  step = reconcileDone({ previousPending: step.previousPending, done: { snapshot: snap(['PR_1', 'PR_2']), cached: false }, seen: step.seen });
  assert.deepEqual(step.notifyIds, ['PR_2']);
  assert.deepEqual([...step.previousPending], ['PR_1', 'PR_2']);
});

test('a cached first refresh sets the baseline', async () => {
  const { reconcileDone } = await import('../public/lib/notify.js');
  const snapshot = { org: 'acme', viewerLogin: 'ana', fetchedAt: 'x', failedRepos: [], prs: [makePr({ id: 'PR_1', pendingReviewers: [{ kind: 'user', name: 'ana' }] })] };
  const step = reconcileDone({ previousPending: null, done: { snapshot, cached: true }, seen: [] });
  assert.deepEqual(step.notifyIds, []);
  assert.deepEqual([...step.previousPending], ['PR_1']);
});
