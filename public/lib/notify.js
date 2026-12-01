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
