import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePr, classifyGhError, createGithubClient, defaultRunGh, MERGE_BATCH, GH_TIMEOUT_MS, REPO_PRS_QUERY,
} from '../src/github.js';

const REPO = { owner: 'acme', name: 'repo-a' };
let seq = 0;
const prNode = (o = {}) => {
  seq += 1;
  return {
    id: `PR_${seq}`, number: seq, isDraft: false, title: `Title ${seq}`, url: `https://github.com/acme/repo-a/pull/${seq}`,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    author: { login: 'sam' }, reviewDecision: null, mergeable: 'MERGEABLE',
    reviewRequests: { nodes: [] }, reviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    ...o,
  };
};
const approvedNode = () => prNode({ reviews: { nodes: [{ author: { login: 'ana', __typename: 'User' }, state: 'APPROVED', submittedAt: '2026-11-03T00:00:00Z' }] } });
const queryOf = (args) => args.find((a) => a.startsWith('query=')) ?? '';
const isRepos = (args) => queryOf(args).includes('organization(');
const isRepoPrs = (args) => queryOf(args).includes('repository(');
const isMerge = (args) => queryOf(args).includes('nodes(ids:');
const idsOf = (args) => [...queryOf(args).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const reposPage = ({ repos, hasNextPage = false, endCursor = null }) => JSON.stringify({
  data: {
    rateLimit: { cost: 1, remaining: 4999 }, viewer: { login: 'ana' },
    organization: { repositories: { pageInfo: { hasNextPage, endCursor }, nodes: repos } },
  },
});
const repoNode = (name, open) => ({ name, owner: { login: 'acme' }, pullRequests: { totalCount: open } });
const prsPage = ({ nodes, hasNextPage = false, endCursor = null, cost = 2, remaining = 4990 }) => JSON.stringify({
  data: { rateLimit: { cost, remaining }, repository: { pullRequests: { pageInfo: { hasNextPage, endCursor }, nodes } } },
});
const mergeReply = (args, state = 'CLEAN') => JSON.stringify({
  data: { rateLimit: { cost: 1, remaining: 4980 }, nodes: idsOf(args).map((id) => ({ id, mergeStateStatus: state })) },
});
const fakeRunGh = (handler) => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    return handler(args, calls.length);
  };
  return { runGh, calls };
};

test('normalizePr maps reviewers, reviews, bots, ghost authors and CI with the repo context', () => {
  const pr = normalizePr(prNode({
    id: 'PR_X', number: 7, author: null,
    reviewRequests: { nodes: [
      { requestedReviewer: { __typename: 'User', login: 'ana' } },
      { requestedReviewer: { __typename: 'Bot', login: 'helper' } },
      { requestedReviewer: { __typename: 'Team', slug: 'core' } },
      { requestedReviewer: null },
    ] },
    reviews: { nodes: [
      { author: { login: 'bob', __typename: 'User' }, state: 'APPROVED', submittedAt: '2026-11-03T00:00:00Z' },
      { author: { login: 'helper', __typename: 'Bot' }, state: 'COMMENTED', submittedAt: '2026-11-03T00:00:00Z' },
      { author: null, state: 'COMMENTED', submittedAt: '2026-11-04T00:00:00Z' },
    ] },
    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
  }), { owner: 'acme', repo: 'repo-a' });
  assert.equal(pr.id, 'PR_X');
  assert.equal(pr.key, 'repo-a#7');
  assert.equal(pr.owner, 'acme');
  assert.equal(pr.repo, 'repo-a');
  assert.equal(pr.author, 'ghost');
  assert.deepEqual(pr.pendingReviewers, [{ kind: 'user', name: 'ana' }, { kind: 'user', name: 'helper' }, { kind: 'team', name: 'core' }]);
  assert.deepEqual(pr.reviews.map((r) => [r.author, r.isBot]), [['bob', false], ['helper', true], ['ghost', false]]);
  assert.equal(pr.ci, null);
  assert.equal(pr.mergeState, null);
  assert.equal(pr.reviewDecision, null);
});

test('normalizePr drops unsubmitted PENDING reviews', () => {
  const pr = normalizePr(prNode({ reviews: { nodes: [{ author: { login: 'ana', __typename: 'User' }, state: 'PENDING', submittedAt: null }] } }), { owner: 'acme', repo: 'repo-a' });
  assert.deepEqual(pr.reviews, []);
});

test('review history excludes COMMENTED reviews so change requests stay in the window', () =>
  assert.match(REPO_PRS_QUERY, /reviews\(last: 30, states: \[APPROVED, CHANGES_REQUESTED, DISMISSED\]\)/));

test('listRepos keeps repos with open PRs and paginates', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => repoNode(`r${String(i).padStart(3, '0')}`, i % 2));
  const page2 = [repoNode('s1', 1), repoNode('s2', 4), repoNode('s3', 2)];
  const { runGh, calls } = fakeRunGh((args, n) => (n === 1
    ? reposPage({ repos: page1, hasNextPage: true, endCursor: 'c1' })
    : reposPage({ repos: page2 })));
  const { viewerLogin, repos } = await createGithubClient({ runGh }).listRepos('acme');
  assert.equal(repos.length, 53);
  assert.deepEqual(repos[0], { owner: 'acme', name: 'r001', open: 1 });
  assert.deepEqual(repos.at(-1), { owner: 'acme', name: 's3', open: 2 });
  assert.equal(viewerLogin, 'ana');
  assert.ok(calls.every(isRepos));
  assert.ok(calls[0].join(' ').includes('-f org=acme'));
  assert.ok(calls[1].join(' ').includes('-f cursor=c1'));
});

test('fetchRepo paginates PRs, drops drafts, and normalizes with the repo context', async () => {
  const first = Array.from({ length: 50 }, (_, i) => prNode({ isDraft: i < 2 }));
  const second = Array.from({ length: 7 }, () => prNode());
  const { runGh, calls } = fakeRunGh((args, n) => {
    if (isMerge(args)) return mergeReply(args);
    return n === 1 ? prsPage({ nodes: first, hasNextPage: true, endCursor: 'p1' }) : prsPage({ nodes: second });
  });
  const { prs } = await createGithubClient({ runGh }).fetchRepo(REPO);
  assert.equal(prs.length, 55);
  assert.ok(prs.every((pr) => pr.repo === 'repo-a' && pr.owner === 'acme' && pr.key === `repo-a#${pr.number}`));
  const prCalls = calls.filter(isRepoPrs);
  assert.equal(prCalls.length, 2);
  const firstArgs = prCalls[0].join(' ');
  assert.ok(firstArgs.includes('-f owner=acme') && firstArgs.includes('-f name=repo-a') && firstArgs.includes('-F first=50'));
  assert.ok(prCalls[1].join(' ').includes('-f cursor=p1'));
});

test('fetchRepo checks merge state of candidates in batches and calls onMergeCheck once', async () => {
  const candidates = Array.from({ length: 45 }, approvedNode);
  const others = Array.from({ length: 5 }, () => prNode());
  const { runGh, calls } = fakeRunGh((args) => (isMerge(args) ? mergeReply(args, 'BLOCKED') : prsPage({ nodes: [...candidates, ...others] })));
  let mergeChecks = 0;
  const { prs } = await createGithubClient({ runGh }).fetchRepo(REPO, { onMergeCheck: () => { mergeChecks += 1; } });
  assert.equal(MERGE_BATCH, 20);
  assert.deepEqual(calls.filter(isMerge).map((args) => idsOf(args).length), [20, 20, 5]);
  assert.equal(mergeChecks, 1);
  const byId = new Map(prs.map((pr) => [pr.id, pr]));
  assert.ok(candidates.every((node) => byId.get(node.id).mergeState === 'BLOCKED'));
  assert.ok(others.every((node) => byId.get(node.id).mergeState === null));
});

test('fetchRepo without candidates skips the merge check', async () => {
  const { runGh, calls } = fakeRunGh(() => prsPage({ nodes: [prNode()] }));
  let mergeChecks = 0;
  await createGithubClient({ runGh }).fetchRepo(REPO, { onMergeCheck: () => { mergeChecks += 1; } });
  assert.equal(calls.filter(isMerge).length, 0);
  assert.equal(mergeChecks, 0);
});

test('fetchRepo stats sum cost and keep the last remaining', async () => {
  const { runGh } = fakeRunGh((args) => (isMerge(args) ? mergeReply(args) : prsPage({ nodes: [approvedNode()], cost: 2, remaining: 4990 })));
  const { stats } = await createGithubClient({ runGh }).fetchRepo(REPO);
  assert.deepEqual(stats, { cost: 3, remaining: 4980 });
});

test('invalid node id is rejected before the merge query', async () => {
  const { runGh, calls } = fakeRunGh((args) => (isMerge(args) ? mergeReply(args) : prsPage({ nodes: [{ ...approvedNode(), id: 'x") { evil' }] })));
  await assert.rejects(createGithubClient({ runGh }).fetchRepo(REPO), (err) => err.kind === 'unknown');
  assert.equal(calls.filter(isMerge).length, 0);
});

test('GraphQL errors in a 200 response reject as unknown', async () => {
  const { runGh } = fakeRunGh(() => JSON.stringify({ errors: [{ message: 'Something broke' }] }));
  await assert.rejects(createGithubClient({ runGh }).fetchRepo(REPO), (err) => err.kind === 'unknown' && err.message === 'Something broke');
});

test('GraphQL RATE_LIMITED error is rate_limited', async () => {
  const { runGh } = fakeRunGh(() => JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }));
  await assert.rejects(createGithubClient({ runGh }).listRepos('acme'), (err) => err.kind === 'rate_limited' && err.secondary === false);
});

test('HTML in stdout rejects as transient', async () => {
  const { runGh } = fakeRunGh(() => '<!DOCTYPE html><html>Unicorn</html>');
  await assert.rejects(createGithubClient({ runGh }).listRepos('acme'), (err) => err.kind === 'transient');
});

test('classifyGhError', () => {
  const kind = (err) => classifyGhError(err).kind;
  assert.equal(kind({ stderr: 'gh: Bad credentials (HTTP 401)' }), 'auth');
  assert.equal(kind({ stderr: 'To get started with GitHub CLI, please run:  gh auth login' }), 'auth');
  assert.equal(kind({ stderr: 'gh: Not Found (HTTP 404)' }), 'not_found');
  assert.equal(kind({ stderr: 'gh: HTTP 502' }), 'transient');
  assert.equal(kind({ stderr: 'gh: HTTP 504' }), 'transient');
  assert.equal(kind({ stderr: '', stdout: '  <html>' }), 'transient');
  assert.equal(kind({ message: 'connect ETIMEDOUT' }), 'transient');
  assert.equal(kind({ message: 'read ECONNRESET' }), 'transient');
  assert.deepEqual(classifyGhError({ stderr: 'GraphQL: Something\n' }), { kind: 'unknown', message: 'GraphQL: Something' });
});

test('classifyGhError rate limits', () => {
  assert.deepEqual(classifyGhError({ stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' }),
    { kind: 'rate_limited', message: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)', secondary: false });
  assert.equal(classifyGhError({ stderr: 'You have exceeded a secondary rate limit. Please wait a few minutes.' }).secondary, true);
  assert.equal(classifyGhError({ stderr: 'You have triggered an abuse detection mechanism.' }).secondary, true);
});

test('a gh call killed by the timeout is transient', () => {
  assert.deepEqual(
    classifyGhError({ killed: true, signal: 'SIGKILL', stderr: '', message: 'Command failed: gh api graphql -f query=...' }),
    { kind: 'transient', message: 'GitHub CLI did not answer within 60 s' },
  );
});

test('defaultRunGh runs gh with a 60 s timeout and passes kill details on', async () => {
  assert.equal(GH_TIMEOUT_MS, 60000);
  let seenOptions;
  const execFileImpl = (cmd, args, options, callback) => {
    seenOptions = options;
    callback(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL' }), '', '');
  };
  await assert.rejects(defaultRunGh(['api', 'user'], { execFileImpl }), (err) => err.killed === true && err.signal === 'SIGKILL');
  assert.equal(seenOptions.timeout, 60000);
  assert.equal(seenOptions.killSignal, 'SIGKILL');
});

test('fetchRateLimitReset reads the GraphQL reset', async () => {
  const { runGh, calls } = fakeRunGh(() => JSON.stringify({ resources: { graphql: { reset: 1767225600 } } }));
  assert.equal(await createGithubClient({ runGh }).fetchRateLimitReset(), 1767225600000);
  assert.deepEqual(calls[0], ['api', 'rate_limit']);
  const failing = async () => { throw { stderr: 'gh: HTTP 502' }; };
  assert.equal(await createGithubClient({ runGh: failing }).fetchRateLimitReset(), null);
});

test('validateOrg rejects not_found on HTTP 404', async () => {
  const runGh = async () => { throw { stderr: 'gh: Not Found (HTTP 404)', stdout: '' }; };
  await assert.rejects(createGithubClient({ runGh }).validateOrg('acme'), (err) => err.kind === 'not_found');
});

test('validateOrg calls the orgs endpoint', async () => {
  const { runGh, calls } = fakeRunGh(() => '{"login":"acme"}');
  await createGithubClient({ runGh }).validateOrg('acme');
  assert.deepEqual(calls[0], ['api', 'orgs/acme']);
});

test('listRepos keeps the open PR count and fetchRepo asks only for that many', async () => {
  const { runGh: listGh } = fakeRunGh(() => reposPage({ repos: [repoNode('repo-a', 3), repoNode('repo-b', 80)] }));
  const { repos } = await createGithubClient({ runGh: listGh }).listRepos('acme');
  assert.deepEqual(repos, [{ owner: 'acme', name: 'repo-a', open: 3 }, { owner: 'acme', name: 'repo-b', open: 80 }]);
  const { runGh, calls } = fakeRunGh(() => prsPage({ nodes: [prNode()] }));
  await createGithubClient({ runGh }).fetchRepo(repos[0]);
  await createGithubClient({ runGh }).fetchRepo(repos[1]);
  assert.ok(calls[0].join(' ').includes('-F first=3'));
  assert.ok(calls[1].join(' ').includes('-F first=50'));
});
