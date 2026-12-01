/** @typedef {import('./types.js').NormalizedPr} NormalizedPr */
/** @typedef {import('./types.js').PrStatus} PrStatus */
/** @typedef {import('./types.js').BlockReason} BlockReason */

const isBotReview = (review) => review.isBot || review.author.endsWith('[bot]');

/**
 * @param {NormalizedPr} pr
 * @returns {Map<string, 'APPROVED'|'CHANGES_REQUESTED'>}
 */
export function latestOpinionatedByReviewer(pr) {
  const latest = new Map();
  const ordered = [...pr.reviews].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  for (const review of ordered) {
    if (isBotReview(review) || review.author === pr.author) {
      continue;
    }
    if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED') {
      latest.set(review.author, review.state);
    } else if (review.state === 'DISMISSED') {
      latest.delete(review.author);
    }
  }
  return latest;
}

function reviewersWith(latest, state) {
  return [...latest].filter(([, value]) => value === state).map(([author]) => author).sort();
}

function evaluate(pr) {
  const latest = latestOpinionatedByReviewer(pr);
  const approvedBy = reviewersWith(latest, 'APPROVED');
  const changesBy = reviewersWith(latest, 'CHANGES_REQUESTED');
  const hasRepoRule = pr.reviewDecision !== null;
  const changesRequested = hasRepoRule ? pr.reviewDecision === 'CHANGES_REQUESTED' : changesBy.length > 0;
  const approvalReached = hasRepoRule
    ? pr.reviewDecision === 'APPROVED'
    : approvedBy.length > 0 && changesBy.length === 0;
  return { approvedBy, changesBy, hasRepoRule, changesRequested, approvalReached };
}

/**
 * @param {NormalizedPr} pr
 * @returns {BlockReason[]}
 */
function blockReasons(pr) {
  const reasons = [];
  if (pr.ci === 'FAILURE' || pr.ci === 'ERROR') {
    reasons.push('ci_failing');
  }
  if (pr.ci === 'PENDING' || pr.ci === 'EXPECTED') {
    reasons.push('ci_running');
  }
  if (pr.mergeable === 'CONFLICTING' || pr.mergeState === 'DIRTY') {
    reasons.push('conflict');
  }
  if (pr.mergeState === 'BLOCKED' || pr.mergeState === 'BEHIND') {
    reasons.push('github_blocked');
  }
  if (pr.mergeState === 'UNKNOWN' || pr.mergeState === null) {
    reasons.push('merge_unknown');
  }
  return reasons;
}

/**
 * @param {NormalizedPr} pr
 * @returns {boolean}
 */
export function isMergeCandidate(pr) {
  const { changesRequested, approvalReached } = evaluate(pr);
  return approvalReached && !changesRequested;
}

/**
 * @param {NormalizedPr} pr
 * @returns {PrStatus}
 */
export function derivePrState(pr) {
  const { approvedBy, changesBy, hasRepoRule, changesRequested, approvalReached } = evaluate(pr);
  const base = { approvedBy, changesBy, noRepoRule: !hasRepoRule };
  if (changesRequested) {
    return { ...base, state: 'changes_requested', reasons: [] };
  }
  if (approvalReached) {
    const reasons = blockReasons(pr);
    return { ...base, state: reasons.length === 0 ? 'ready' : 'approved_blocked', reasons };
  }
  const state = pr.pendingReviewers.length > 0 ? 'awaiting_review' : 'no_reviewer';
  return { ...base, state, reasons: [] };
}
