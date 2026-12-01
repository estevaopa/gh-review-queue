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
