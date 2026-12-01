import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSearchQuery, normalizePr, classifyGhError, createGithubClient, SEARCH_CAP, MERGE_BATCH,
} from '../src/github.js';

let seq = 0;
const prNode = (o = {}) => {
  seq += 1;
  return {
    id: `PR_${seq}`, number: seq, title: `Title ${seq}`, url: `https://github.com/acme/repo-a/pull/${seq}`,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    author: { login: 'sam' }, repository: { name: 'repo-a', owner: { login: 'acme' } },
    reviewDecision: null, mergeable: 'MERGEABLE',
    reviewRequests: { nodes: [] }, reviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    ...o,
  };
};
const approvedNode = () => prNode({ reviews: { nodes: [{ author: { login: 'ana', __typename: 'User' }, state: 'APPROVED', submittedAt: '2026-11-03T00:00:00Z' }] } });
const searchPage = ({ nodes, hasNextPage = false, endCursor = null, issueCount = nodes.length, cost = 2, remaining = 4990 }) => JSON.stringify({
  data: { rateLimit: { cost, remaining }, viewer: { login: 'ana' }, search: { issueCount, pageInfo: { hasNextPage, endCursor }, nodes } },
});
const queryOf = (args) => args.find((a) => a.startsWith('query=')) ?? '';
const isSearch = (args) => queryOf(args).includes('search(');
const isMerge = (args) => queryOf(args).includes('nodes(ids:');
const idsOf = (args) => [...queryOf(args).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const mergeReply = (args, state = 'CLEAN', cost = 1, remaining = 4980) => JSON.stringify({
  data: { rateLimit: { cost, remaining }, nodes: idsOf(args).map((id) => ({ id, mergeStateStatus: state })) },
});
const fakeRunGh = (handler) => {
  const calls = [];
  const runGh = async (args) => {
    calls.push(args);
    return handler(args, calls.length);
  };
  return { runGh, calls };
};
const FIXED_NOW = () => new Date('2026-11-30T12:00:00Z');

test('buildSearchQuery scopes to the org, open non-draft PRs of non-archived repos', () =>
  assert.equal(buildSearchQuery('acme'), 'org:acme is:pr is:open draft:false archived:false'));

test('normalizePr maps reviewers, reviews, bots, ghost authors and CI', () => {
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
  }));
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
  const pr = normalizePr(prNode({ reviews: { nodes: [{ author: { login: 'ana', __typename: 'User' }, state: 'PENDING', submittedAt: null }] } }));
  assert.deepEqual(pr.reviews, []);
});

test('normalizePr keeps commits without rollup and repos with a rule', () => {
  const pr = normalizePr(prNode({ reviewDecision: 'REVIEW_REQUIRED', commits: { nodes: [] } }));
  assert.equal(pr.reviewDecision, 'REVIEW_REQUIRED');
  assert.equal(pr.ci, null);
});

test('fetchSnapshot follows pagination', async () => {
  const { runGh, calls } = fakeRunGh((args, n) => {
    if (isMerge(args)) return mergeReply(args);
    if (n === 1) return searchPage({ nodes: Array.from({ length: 50 }, () => prNode()), hasNextPage: true, endCursor: 'c1', issueCount: 57 });
    return searchPage({ nodes: Array.from({ length: 7 }, () => prNode()), issueCount: 57 });
  });
  const { snapshot } = await createGithubClient({ runGh, now: FIXED_NOW }).fetchSnapshot('acme');
  assert.equal(snapshot.prs.length, 57);
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.total, 57);
  const second = calls.filter(isSearch)[1];
  assert.ok(second.join(' ').includes('-f cursor=c1'));
  assert.ok(calls.filter(isSearch)[0].join(' ').includes('-f q=org:acme is:pr is:open draft:false archived:false'));
  assert.ok(calls.filter(isSearch)[0].join(' ').includes('-F first=50'));
});

test('fetchSnapshot truncates at SEARCH_CAP', async () => {
  const { runGh, calls } = fakeRunGh((args) => {
    if (isMerge(args)) return mergeReply(args);
    return searchPage({ nodes: Array.from({ length: 50 }, () => prNode()), hasNextPage: true, endCursor: 'next', issueCount: 1500 });
  });
  const { snapshot } = await createGithubClient({ runGh, now: FIXED_NOW }).fetchSnapshot('acme');
  assert.equal(snapshot.prs.length, SEARCH_CAP);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.total, 1500);
  assert.equal(calls.filter(isSearch).length, 20);
});

test('merge state only for candidates, in batches of MERGE_BATCH', async () => {
  const candidates = Array.from({ length: 45 }, approvedNode);
  const others = Array.from({ length: 5 }, () => prNode());
  const { runGh, calls } = fakeRunGh((args) => {
    if (isMerge(args)) return mergeReply(args, 'BLOCKED');
    return searchPage({ nodes: [...candidates, ...others] });
  });
  const { snapshot } = await createGithubClient({ runGh, now: FIXED_NOW }).fetchSnapshot('acme');
  assert.equal(MERGE_BATCH, 20);
  assert.deepEqual(calls.filter(isMerge).map((args) => idsOf(args).length), [20, 20, 5]);
  const byId = new Map(snapshot.prs.map((pr) => [pr.id, pr]));
  assert.ok(candidates.every((node) => byId.get(node.id).mergeState === 'BLOCKED'));
  assert.ok(others.every((node) => byId.get(node.id).mergeState === null));
});

test('invalid node id is rejected before building the merge query', async () => {
  const { runGh, calls } = fakeRunGh((args) => {
    if (isMerge(args)) return mergeReply(args);
    return searchPage({ nodes: [{ ...approvedNode(), id: 'x") { evil' }] });
  });
  await assert.rejects(createGithubClient({ runGh, now: FIXED_NOW }).fetchSnapshot('acme'), (err) => err.kind === 'unknown');
  assert.equal(calls.filter(isMerge).length, 0);
});

test('stats sum cost, keep last remaining, and the viewer comes from the first page', async () => {
  const { runGh } = fakeRunGh((args, n) => {
    if (isMerge(args)) return mergeReply(args, 'CLEAN', 1, 4900);
    if (n === 1) return searchPage({ nodes: [approvedNode()], hasNextPage: true, endCursor: 'c1', cost: 2, remaining: 4950 });
    return searchPage({ nodes: [prNode()], cost: 2, remaining: 4940 });
  });
  const { snapshot, stats } = await createGithubClient({ runGh, now: FIXED_NOW }).fetchSnapshot('acme');
  assert.equal(stats.cost, 5);
  assert.equal(stats.remaining, 4900);
  assert.equal(snapshot.viewerLogin, 'ana');
  assert.equal(snapshot.org, 'acme');
  assert.equal(snapshot.fetchedAt, '2026-11-30T12:00:00.000Z');
});

test('GraphQL errors in a 200 response reject as unknown', async () => {
  const { runGh } = fakeRunGh(() => JSON.stringify({ errors: [{ message: 'Something broke' }] }));
  await assert.rejects(createGithubClient({ runGh }).fetchSnapshot('acme'), (err) => err.kind === 'unknown' && err.message === 'Something broke');
});

test('HTML in stdout rejects as transient', async () => {
  const { runGh } = fakeRunGh(() => '<!DOCTYPE html><html>Unicorn</html>');
  await assert.rejects(createGithubClient({ runGh }).fetchSnapshot('acme'), (err) => err.kind === 'transient');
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
  assert.equal(kind({ stderr: 'API rate limit exceeded' }), 'transient');
  assert.deepEqual(classifyGhError({ stderr: 'GraphQL: Something\n' }), { kind: 'unknown', message: 'GraphQL: Something' });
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

test('review history excludes COMMENTED reviews so change requests stay in the window', async () => {
  const { SEARCH_QUERY } = await import('../src/github.js');
  assert.match(SEARCH_QUERY, /reviews\(last: 30, states: \[APPROVED, CHANGES_REQUESTED, DISMISSED\]\)/);
});

test('a gh call killed by the timeout is transient', () => {
  assert.deepEqual(
    classifyGhError({ killed: true, signal: 'SIGKILL', stderr: '', message: 'Command failed: gh api graphql -f query=...' }),
    { kind: 'transient', message: 'GitHub CLI did not answer within 60 s' },
  );
});

test('defaultRunGh runs gh with a 60 s timeout and passes kill details on', async () => {
  const { defaultRunGh, GH_TIMEOUT_MS } = await import('../src/github.js');
  assert.equal(GH_TIMEOUT_MS, 60000);
  let seenOptions;
  const execFileImpl = (cmd, args, options, callback) => {
    seenOptions = options;
    const error = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL' });
    callback(error, '', '');
  };
  await assert.rejects(defaultRunGh(['api', 'user'], { execFileImpl }), (err) => err.killed === true && err.signal === 'SIGKILL');
  assert.equal(seenOptions.timeout, 60000);
  assert.equal(seenOptions.killSignal, 'SIGKILL');
});
