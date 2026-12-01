/**
 * @typedef {object} PendingReviewer
 * @property {'user'|'team'} kind
 * @property {string} name Login for users, slug for teams.
 */

/**
 * @typedef {object} Review
 * @property {string} author
 * @property {boolean} isBot
 * @property {'APPROVED'|'CHANGES_REQUESTED'|'COMMENTED'|'DISMISSED'|'PENDING'} state
 * @property {string} submittedAt ISO 8601.
 */

/**
 * @typedef {object} NormalizedPr
 * @property {string} id GraphQL node id.
 * @property {string} key "repo#number".
 * @property {string} owner
 * @property {string} repo
 * @property {number} number
 * @property {string} title
 * @property {string} url
 * @property {string} author
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {PendingReviewer[]} pendingReviewers
 * @property {Review[]} reviews
 * @property {'APPROVED'|'CHANGES_REQUESTED'|'REVIEW_REQUIRED'|null} reviewDecision Null when the base branch has no required-review rule.
 * @property {'MERGEABLE'|'CONFLICTING'|'UNKNOWN'} mergeable
 * @property {'CLEAN'|'BLOCKED'|'BEHIND'|'DIRTY'|'UNSTABLE'|'HAS_HOOKS'|'UNKNOWN'|'DRAFT'|null} mergeState Null when not fetched.
 * @property {'SUCCESS'|'FAILURE'|'ERROR'|'PENDING'|'EXPECTED'|null} ci Null when the head commit has no checks.
 */

/**
 * @typedef {'ci_failing'|'ci_running'|'conflict'|'github_blocked'|'merge_unknown'} BlockReason
 */

/**
 * @typedef {object} PrStatus
 * @property {'changes_requested'|'ready'|'approved_blocked'|'awaiting_review'|'no_reviewer'} state
 * @property {BlockReason[]} reasons
 * @property {string[]} approvedBy
 * @property {string[]} changesBy
 * @property {boolean} noRepoRule
 */

/**
 * @typedef {object} Snapshot
 * @property {string} org
 * @property {string} viewerLogin
 * @property {string} fetchedAt
 * @property {NormalizedPr[]} prs
 * @property {string[]} failedRepos Repositories whose last load failed; their previous pull requests are kept.
 */

export {};
