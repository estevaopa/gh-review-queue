import { test } from 'node:test';
import assert from 'node:assert/strict';
import { derivePrState, isMergeCandidate } from '../public/lib/state.js';
import { makePr, review } from './helpers.js';

const ANA_OK = [review('ana', 'APPROVED', '2026-11-02T00:00:00Z')];
const s = (o) => derivePrState(makePr(o));

test('no reviewer: nothing pending, no reviews', () => assert.equal(s({}).state, 'no_reviewer'));
test('awaiting review: user pending, no approval', () =>
  assert.equal(s({ pendingReviewers: [{ kind: 'user', name: 'ana' }] }).state, 'awaiting_review'));
test('panel rule: approval, CI success, CLEAN → ready with noRepoRule', () => {
  const r = s({ reviews: ANA_OK });
  assert.equal(r.state, 'ready'); assert.equal(r.noRepoRule, true); assert.deepEqual(r.approvedBy, ['ana']);
});
test('repo rule: REVIEW_REQUIRED overrides one approval; nobody pending → no_reviewer', () =>
  assert.equal(s({ reviewDecision: 'REVIEW_REQUIRED', reviews: ANA_OK }).state, 'no_reviewer'));
test('repo rule: REVIEW_REQUIRED with pending → awaiting_review', () =>
  assert.equal(s({ reviewDecision: 'REVIEW_REQUIRED', reviews: ANA_OK, pendingReviewers: [{ kind: 'user', name: 'bob' }] }).state, 'awaiting_review'));
test('repo rule APPROVED → ready, noRepoRule false', () => {
  const r = s({ reviewDecision: 'APPROVED', reviews: ANA_OK });
  assert.equal(r.state, 'ready'); assert.equal(r.noRepoRule, false);
});
for (const [ci, reason] of [['FAILURE', 'ci_failing'], ['ERROR', 'ci_failing'], ['PENDING', 'ci_running'], ['EXPECTED', 'ci_running']]) {
  test(`approved + CI ${ci} → ${reason}`, () => {
    const r = s({ reviews: ANA_OK, ci });
    assert.equal(r.state, 'approved_blocked'); assert.deepEqual(r.reasons, [reason]);
  });
}
test('CONFLICTING or DIRTY → conflict (once)', () =>
  assert.deepEqual(s({ reviews: ANA_OK, mergeable: 'CONFLICTING', mergeState: 'DIRTY' }).reasons, ['conflict']));
test('BLOCKED and BEHIND → github_blocked', () => {
  assert.deepEqual(s({ reviews: ANA_OK, mergeState: 'BLOCKED' }).reasons, ['github_blocked']);
  assert.deepEqual(s({ reviews: ANA_OK, mergeState: 'BEHIND' }).reasons, ['github_blocked']);
});
test('mergeState UNKNOWN or null → merge_unknown, never ready', () => {
  assert.deepEqual(s({ reviews: ANA_OK, mergeState: 'UNKNOWN' }).reasons, ['merge_unknown']);
  assert.deepEqual(s({ reviews: ANA_OK, mergeState: null }).reasons, ['merge_unknown']);
});
test('mergeable UNKNOWN alone is not a conflict', () =>
  assert.equal(s({ reviews: ANA_OK, mergeable: 'UNKNOWN' }).state, 'ready'));
test('no CI (null) counts as ok; HAS_HOOKS counts as clean', () =>
  assert.equal(s({ reviews: ANA_OK, ci: null, mergeState: 'HAS_HOOKS' }).state, 'ready'));
test('reasons keep fixed order', () =>
  assert.deepEqual(s({ reviews: ANA_OK, ci: 'FAILURE', mergeable: 'CONFLICTING', mergeState: 'BLOCKED' }).reasons, ['ci_failing', 'conflict', 'github_blocked']));
test('panel rule: changes requested beats approvals', () => {
  const r = s({ reviews: [...ANA_OK, review('bob', 'CHANGES_REQUESTED', '2026-11-03T00:00:00Z')] });
  assert.equal(r.state, 'changes_requested'); assert.deepEqual(r.changesBy, ['bob']);
});
test('repo rule CHANGES_REQUESTED', () => assert.equal(s({ reviewDecision: 'CHANGES_REQUESTED' }).state, 'changes_requested'));
test('latest opinionated wins: APPROVED then CHANGES_REQUESTED', () =>
  assert.equal(s({ reviews: [...ANA_OK, review('ana', 'CHANGES_REQUESTED', '2026-11-04T00:00:00Z')] }).state, 'changes_requested'));
test('reviews out of order are sorted by submittedAt', () =>
  assert.equal(s({ reviews: [review('ana', 'CHANGES_REQUESTED', '2026-11-04T00:00:00Z'), ...ANA_OK] }).state, 'changes_requested'));
test('COMMENTED after APPROVED keeps the approval', () =>
  assert.equal(s({ reviews: [...ANA_OK, review('ana', 'COMMENTED', '2026-11-04T00:00:00Z')] }).state, 'ready'));
test('DISMISSED clears the approval', () =>
  assert.equal(s({ reviews: [...ANA_OK, review('ana', 'DISMISSED', '2026-11-04T00:00:00Z')] }).state, 'no_reviewer'));
test('author self-review and bot reviews are ignored', () =>
  assert.equal(s({ reviews: [review('sam', 'APPROVED', '2026-11-02T00:00:00Z'), review('helper', 'APPROVED', '2026-11-02T00:00:00Z', true), review('ci-helper[bot]', 'APPROVED', '2026-11-02T00:00:00Z')] }).state, 'no_reviewer'));
test('only COMMENTED reviews and nobody pending → no_reviewer', () =>
  assert.equal(s({ reviews: [review('ana', 'COMMENTED', '2026-11-02T00:00:00Z')] }).state, 'no_reviewer'));
test('isMergeCandidate: approval reached and no changes requested', () => {
  assert.equal(isMergeCandidate(makePr({ reviews: ANA_OK })), true);
  assert.equal(isMergeCandidate(makePr({ reviewDecision: 'REVIEW_REQUIRED', reviews: ANA_OK })), false);
  assert.equal(isMergeCandidate(makePr({ reviewDecision: 'APPROVED' })), true);
});
