import { execFile } from 'node:child_process';
import { isMergeCandidate } from '../public/lib/state.js';

/** @typedef {import('../public/lib/types.js').NormalizedPr} NormalizedPr */
/** @typedef {import('../public/lib/types.js').Snapshot} Snapshot */
/** @typedef {{kind: 'auth'|'not_found'|'transient'|'unknown', message: string}} GhFailure */

export const PAGE_SIZE = 50;
export const MERGE_BATCH = 20;
export const SEARCH_CAP = 1000;
export const GH_TIMEOUT_MS = 60000;

export const SEARCH_QUERY = `query($q: String!, $first: Int!, $cursor: String) {
  rateLimit { cost remaining }
  viewer { login }
  search(query: $q, type: ISSUE, first: $first, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      id number title url createdAt updatedAt
      author { login }
      repository { name owner { login } }
      reviewDecision mergeable
      reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Team { slug } } } }
      reviews(last: 30, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) { nodes { author { login __typename } state submittedAt } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    } }
  }
}`;

const NODE_ID = /^[A-Za-z0-9_=-]+$/;

/**
 * @param {string} org
 * @returns {string}
 */
export function buildSearchQuery(org) {
  return `org:${org} is:pr is:open draft:false archived:false`;
}

/**
 * @param {string[]} ids
 * @returns {string}
 */
function buildMergeStateQuery(ids) {
  for (const id of ids) {
    if (!NODE_ID.test(id)) {
      throw { kind: 'unknown', message: `Invalid pull request id: ${id}` };
    }
  }
  const list = ids.map((id) => `"${id}"`).join(', ');
  return `query { rateLimit { cost remaining } nodes(ids: [${list}]) { ... on PullRequest { id mergeStateStatus } } }`;
}

function toPendingReviewer(reviewer) {
  if (!reviewer) {
    return [];
  }
  if (reviewer.__typename === 'Team') {
    return [{ kind: 'team', name: reviewer.slug }];
  }
  return reviewer.login ? [{ kind: 'user', name: reviewer.login }] : [];
}

/**
 * @param {object} node A PullRequest node from SEARCH_QUERY.
 * @returns {NormalizedPr}
 */
export function normalizePr(node) {
  return {
    id: node.id,
    key: `${node.repository.name}#${node.number}`,
    owner: node.repository.owner.login,
    repo: node.repository.name,
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author?.login ?? 'ghost',
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    pendingReviewers: node.reviewRequests.nodes.flatMap((request) => toPendingReviewer(request.requestedReviewer)),
    reviews: node.reviews.nodes
      .filter((review) => review.state !== 'PENDING' && review.submittedAt)
      .map((review) => ({
        author: review.author?.login ?? 'ghost',
        isBot: review.author?.__typename === 'Bot',
        state: review.state,
        submittedAt: review.submittedAt,
      })),
    reviewDecision: node.reviewDecision ?? null,
    mergeable: node.mergeable,
    mergeState: null,
    ci: node.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
  };
}

const firstLine = (text) => (text ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';

/**
 * @param {{stderr?: string, stdout?: string, message?: string}} err
 * @returns {GhFailure}
 */
export function classifyGhError(err) {
  if (err.killed || err.signal) {
    return { kind: 'transient', message: `GitHub CLI did not answer within ${GH_TIMEOUT_MS / 1000} s` };
  }
  const text = `${err.stderr ?? ''}\n${err.message ?? ''}`;
  const message = (firstLine(err.stderr) || firstLine(err.message) || 'Unknown error').slice(0, 300);
  if (/HTTP 401|gh auth login|not logged in|authentication required/i.test(text)) {
    return { kind: 'auth', message };
  }
  if (/HTTP 404|Could not resolve to an Organization/i.test(text)) {
    return { kind: 'not_found', message };
  }
  if (/HTTP 5\d\d|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|timed? ?out|rate limit/i.test(text)
    || (err.stdout ?? '').trimStart().startsWith('<')) {
    return { kind: 'transient', message };
  }
  return { kind: 'unknown', message };
}

/**
 * @param {string[]} args
 * @param {{execFileImpl?: typeof execFile}} [options]
 * @returns {Promise<string>}
 */
export function defaultRunGh(args, { execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    const options = { maxBuffer: 64 * 1024 * 1024, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL' };
    execFileImpl('gh', args, options, (error, stdout, stderr) => {
      if (error) {
        reject({ stderr, stdout, message: error.message, killed: error.killed === true, signal: error.signal ?? null });
      } else {
        resolve(stdout);
      }
    });
  });
}

const chunk = (items, size) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/**
 * @param {{runGh?: (args: string[]) => Promise<string>, now?: () => Date}} [options]
 */
export function createGithubClient({ runGh = defaultRunGh, now = () => new Date() } = {}) {
  async function graphql(args) {
    let stdout;
    try {
      stdout = await runGh(args);
    } catch (err) {
      throw classifyGhError(err);
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw classifyGhError({ stdout, message: 'GitHub returned a response that is not JSON' });
    }
    if (parsed.errors?.length) {
      throw { kind: 'unknown', message: parsed.errors[0].message };
    }
    return parsed.data;
  }

  return {
    /**
     * @param {string} org
     * @returns {Promise<void>}
     */
    async validateOrg(org) {
      try {
        await runGh(['api', `orgs/${org}`]);
      } catch (err) {
        throw classifyGhError(err);
      }
    },

    /**
     * @param {string} org
     * @returns {Promise<{snapshot: Snapshot, stats: {cost: number, remaining: number|null, ms: number}}>}
     */
    async fetchSnapshot(org) {
      const startedAt = now().getTime();
      const q = buildSearchQuery(org);
      const prs = [];
      let cursor = null;
      let hasNextPage = false;
      let total = 0;
      let viewerLogin = '';
      let cost = 0;
      let remaining = null;

      do {
        const args = ['api', 'graphql', '-f', `query=${SEARCH_QUERY}`, '-f', `q=${q}`, '-F', `first=${PAGE_SIZE}`];
        if (cursor) {
          args.push('-f', `cursor=${cursor}`);
        }
        const data = await graphql(args);
        viewerLogin ||= data.viewer.login;
        total = data.search.issueCount;
        for (const node of data.search.nodes) {
          if (node?.id) {
            prs.push(normalizePr(node));
          }
        }
        cost += data.rateLimit.cost;
        remaining = data.rateLimit.remaining;
        hasNextPage = data.search.pageInfo.hasNextPage;
        cursor = data.search.pageInfo.endCursor;
      } while (hasNextPage && prs.length < SEARCH_CAP);

      const kept = prs.slice(0, SEARCH_CAP);
      const byId = new Map(kept.map((pr) => [pr.id, pr]));
      for (const batch of chunk(kept.filter(isMergeCandidate), MERGE_BATCH)) {
        const query = buildMergeStateQuery(batch.map((pr) => pr.id));
        const data = await graphql(['api', 'graphql', '-f', `query=${query}`]);
        for (const node of data.nodes) {
          if (node?.id && byId.has(node.id)) {
            byId.get(node.id).mergeState = node.mergeStateStatus ?? null;
          }
        }
        cost += data.rateLimit.cost;
        remaining = data.rateLimit.remaining;
      }

      return {
        snapshot: {
          org,
          viewerLogin,
          fetchedAt: now().toISOString(),
          total,
          truncated: total > kept.length,
          prs: kept,
        },
        stats: { cost, remaining, ms: now().getTime() - startedAt },
      };
    },
  };
}
