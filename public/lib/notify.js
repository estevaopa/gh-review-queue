import { pruneSeen } from './prefs.js';

/** @typedef {import('./types.js').NormalizedPr} NormalizedPr */

/**
 * @param {NormalizedPr[]} prs
 * @param {string|null} viewerLogin
 * @returns {Set<string>} Ids of PRs with a direct, pending review request for the viewer.
 */
export function directPendingIds(prs, viewerLogin) {
  if (!viewerLogin) {
    return new Set();
  }
  return new Set(prs
    .filter((pr) => pr.pendingReviewers.some((reviewer) => reviewer.kind === 'user' && reviewer.name === viewerLogin))
    .map((pr) => pr.id));
}

/**
 * @param {Set<string>|null} previous Null on the first refresh after the page opens.
 * @param {Set<string>} current
 * @returns {string[]}
 */
export function newlyRequested(previous, current) {
  if (previous === null) {
    return [];
  }
  return [...current].filter((id) => !previous.has(id));
}

/**
 * @param {NormalizedPr} pr
 * @returns {{title: string, body: string, tag: string}}
 */
export function notificationFor(pr) {
  return { title: 'Review requested', body: `${pr.repo}#${pr.number} · ${pr.title}`, tag: pr.id };
}

/**
 * Bookkeeping after each refresh: which PRs to notify, the viewer's pending set for the next
 * refresh, and the seen list pruned to PRs still waiting on the viewer, so that a repeat
 * request after a review is new again.
 *
 * @param {{previousPending: Set<string>|null, seen: string[], prs: NormalizedPr[], viewerLogin: string|null}} input
 * @returns {{notifyIds: string[], pending: Set<string>, seen: string[]}}
 */
export function reconcileRefresh({ previousPending, seen, prs, viewerLogin }) {
  const pending = directPendingIds(prs, viewerLogin);
  return { notifyIds: newlyRequested(previousPending, pending), pending, seen: pruneSeen(seen, pending) };
}

/**
 * Bookkeeping for a finished refresh. The first one after the page opens only sets the baseline
 * (spec: it highlights but does not notify); a cached answer never moves an existing baseline.
 *
 * @param {{previousPending: Set<string>|null, done: {snapshot: import('./types.js').Snapshot, cached: boolean}, seen: string[]}} input
 * @returns {{notifyIds: string[], previousPending: Set<string>, seen: string[]}}
 */
export function reconcileDone({ previousPending, done, seen }) {
  const { snapshot, cached } = done;
  const step = reconcileRefresh({
    previousPending: cached ? null : previousPending,
    seen,
    prs: snapshot.prs,
    viewerLogin: snapshot.viewerLogin,
  });
  return {
    notifyIds: step.notifyIds,
    previousPending: !cached || previousPending === null ? step.pending : previousPending,
    seen: step.seen,
  };
}
