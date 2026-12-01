export const makePr = (o = {}) => ({
  id: 'PR_1', key: 'repo-a#1', owner: 'acme', repo: 'repo-a', number: 1, title: 'Title',
  url: 'https://github.com/acme/repo-a/pull/1', author: 'sam',
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
  pendingReviewers: [], reviews: [], reviewDecision: null,
  mergeable: 'MERGEABLE', mergeState: 'CLEAN', ci: 'SUCCESS', ...o,
});
export const review = (author, state, submittedAt, isBot = false) => ({ author, state, submittedAt, isBot });
