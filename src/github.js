import { execFile } from 'node:child_process';
import { isMergeCandidate } from '../public/lib/state.js';

/** @typedef {import('../public/lib/types.js').NormalizedPr} NormalizedPr */
/** @typedef {{kind: 'auth'|'not_found'|'transient'|'rate_limited'|'unknown', message: string, secondary?: boolean}} GhFailure */
/** @typedef {{cost: number, remaining: number|null}} CallStats */

export const REPO_PAGE_SIZE = 100;
export const PR_PAGE_SIZE = 50;
export const MERGE_BATCH = 20;
export const GH_TIMEOUT_MS = 60000;

export const REPOS_QUERY = `query($org: String!, $cursor: String) {
  rateLimit { cost remaining }
  viewer { login }
  organization(login: $org) {
    repositories(first: ${REPO_PAGE_SIZE}, after: $cursor, isArchived: false, orderBy: {field: NAME, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { name owner { login } pullRequests(states: OPEN) { totalCount } }
    }
  }
}`;

export const REPO_PRS_QUERY = `query($owner: String!, $name: String!, $first: Int!, $cursor: String) {
  rateLimit { cost remaining }
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $first, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number isDraft title url createdAt updatedAt
        author { login }
        reviewDecision mergeable
        reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Team { slug } } } }
        reviews(last: 30, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) { nodes { author { login __typename } state submittedAt } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

const NODE_ID = /^[A-Za-z0-9_=-]+$/;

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
 * @param {object} node A PullRequest node from REPO_PRS_QUERY.
 * @param {{owner: string, repo: string}} context
 * @returns {NormalizedPr}
 */
export function normalizePr(node, { owner, repo }) {
  return {
    id: node.id,
    key: `${repo}#${node.number}`,
    owner,
    repo,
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
 * @param {{stderr?: string, stdout?: string, message?: string, killed?: boolean, signal?: string|null}} err
 * @returns {GhFailure}
 */
export function classifyGhError(err) {
  if (err.killed || err.signal) {
    return { kind: 'transient', message: `GitHub CLI did not answer within ${GH_TIMEOUT_MS / 1000} s` };
  }
  const text = `${err.stderr ?? ''}\n${err.message ?? ''}`;
  const message = (firstLine(err.stderr) || firstLine(err.message) || 'Unknown error').slice(0, 300);
  if (/secondary rate limit|abuse detection/i.test(text)) {
    return { kind: 'rate_limited', message, secondary: true };
  }
  if (/rate limit|RATE_LIMITED/i.test(text)) {
    return { kind: 'rate_limited', message, secondary: false };
  }
  if (/HTTP 401|gh auth login|not logged in|authentication required/i.test(text)) {
    return { kind: 'auth', message };
  }
  if (/HTTP 404|Could not resolve to an Organization/i.test(text)) {
    return { kind: 'not_found', message };
  }
  if (/HTTP 5\d\d|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|timed? ?out/i.test(text)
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
 * @param {{runGh?: (args: string[]) => Promise<string>}} [options]
 */
export function createGithubClient({ runGh = defaultRunGh } = {}) {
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
      const [first] = parsed.errors;
      const failure = classifyGhError({ stderr: `${first.type ?? ''} ${first.message}` });
      throw { ...failure, message: first.message };
    }
    return parsed.data;
  }

  const query = (text, variables) => ['api', 'graphql', '-f', `query=${text}`, ...variables];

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
     * @returns {Promise<{viewerLogin: string, repos: Array<{owner: string, name: string, open: number}>, stats: CallStats}>}
     */
    async listRepos(org) {
      const repos = [];
      const stats = { cost: 0, remaining: null };
      let viewerLogin = '';
      let cursor = null;
      let hasNextPage = false;
      do {
        const data = await graphql(query(REPOS_QUERY, ['-f', `org=${org}`, ...(cursor ? ['-f', `cursor=${cursor}`] : [])]));
        viewerLogin ||= data.viewer.login;
        const page = data.organization.repositories;
        for (const node of page.nodes) {
          if (node.pullRequests.totalCount > 0) {
            repos.push({ owner: node.owner.login, name: node.name, open: node.pullRequests.totalCount });
          }
        }
        stats.cost += data.rateLimit.cost;
        stats.remaining = data.rateLimit.remaining;
        hasNextPage = page.pageInfo.hasNextPage;
        cursor = page.pageInfo.endCursor;
      } while (hasNextPage);
      return { viewerLogin, repos, stats };
    },

    /**
     * @param {{owner: string, name: string, open?: number}} repo The open count sizes the first page; GraphQL cost grows with it.
     * @param {{onMergeCheck?: () => void}} [hooks]
     * @returns {Promise<{prs: NormalizedPr[], stats: CallStats}>}
     */
    async fetchRepo({ owner, name, open = PR_PAGE_SIZE }, { onMergeCheck } = {}) {
      const first = Math.max(1, Math.min(open, PR_PAGE_SIZE));
      const prs = [];
      const stats = { cost: 0, remaining: null };
      let cursor = null;
      let hasNextPage = false;
      do {
        const variables = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `first=${first}`, ...(cursor ? ['-f', `cursor=${cursor}`] : [])];
        const data = await graphql(query(REPO_PRS_QUERY, variables));
        const page = data.repository.pullRequests;
        for (const node of page.nodes) {
          if (node?.id && !node.isDraft) {
            prs.push(normalizePr(node, { owner, repo: name }));
          }
        }
        stats.cost += data.rateLimit.cost;
        stats.remaining = data.rateLimit.remaining;
        hasNextPage = page.pageInfo.hasNextPage;
        cursor = page.pageInfo.endCursor;
      } while (hasNextPage);

      const batches = chunk(prs.filter(isMergeCandidate), MERGE_BATCH);
      if (batches.length > 0) {
        onMergeCheck?.();
      }
      const byId = new Map(prs.map((pr) => [pr.id, pr]));
      for (const batch of batches) {
        const data = await graphql(['api', 'graphql', '-f', `query=${buildMergeStateQuery(batch.map((pr) => pr.id))}`]);
        for (const node of data.nodes) {
          if (node?.id && byId.has(node.id)) {
            byId.get(node.id).mergeState = node.mergeStateStatus ?? null;
          }
        }
        stats.cost += data.rateLimit.cost;
        stats.remaining = data.rateLimit.remaining;
      }
      return { prs, stats };
    },

    /**
     * @returns {Promise<number|null>} Epoch milliseconds when the GraphQL quota resets.
     */
    async fetchRateLimitReset() {
      try {
        const reset = JSON.parse(await runGh(['api', 'rate_limit'])).resources.graphql.reset;
        return Number.isFinite(reset) ? reset * 1000 : null;
      } catch {
        return null;
      }
    },
  };
}
