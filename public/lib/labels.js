/** Display text shared by the page and the terminal output. */

export const STATE_LABELS = Object.freeze({
  no_reviewer: 'No reviewer',
  awaiting_review: 'Awaiting review',
  changes_requested: 'Changes requested',
  approved_blocked: 'Approved, blocked',
  ready: 'Ready to merge',
});

export const REASON_LABELS = Object.freeze({
  ci_failing: 'CI failing',
  ci_running: 'CI running',
  conflict: 'Merge conflict',
  github_blocked: 'Blocked by GitHub',
  merge_unknown: 'Mergeability pending',
});
