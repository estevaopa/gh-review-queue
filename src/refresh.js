/** @typedef {import('../public/lib/types.js').NormalizedPr} NormalizedPr */
/** @typedef {import('../public/lib/types.js').Snapshot} Snapshot */

export const REPO_CONCURRENCY = 4;

const failure = (error) => ({ kind: error?.kind ?? 'unknown', message: error?.message ?? String(error) });

/**
 * Runs one refresh: lists the org's repositories with open pull requests, then loads them
 * in name order with bounded concurrency, emitting progress and each finished repository.
 * A repository that fails keeps its previous pull requests; a rate limit stops the refresh.
 *
 * @param {{
 *   client: {listRepos(org: string): Promise<{viewerLogin: string, repos: Array<{owner: string, name: string, open: number}>, stats: {cost: number, remaining: number|null}}>,
 *            fetchRepo(repo: object, hooks: {onMergeCheck: () => void}): Promise<{prs: NormalizedPr[], stats: {cost: number, remaining: number|null}}>},
 *   org: string,
 *   previous: Snapshot|null,
 *   emit: (event: object) => void,
 *   concurrency?: number,
 *   now?: () => Date,
 * }} options
 * @returns {Promise<{snapshot: Snapshot, stats: {cost: number, remaining: number|null, ms: number, repos: number}}>}
 */
export async function runRefresh({ client, org, previous, emit, concurrency = REPO_CONCURRENCY, now = () => new Date() }) {
  const startedAt = now().getTime();
  emit({ type: 'progress', message: 'Loading repositories…' });
  const list = await client.listRepos(org);
  const total = list.repos.length;
  const results = new Map();
  const failed = new Set();
  let cost = list.stats.cost;
  let remaining = list.stats.remaining;
  let fatal = null;
  let next = 0;

  const worker = async () => {
    while (fatal === null && next < total) {
      const index = next;
      next += 1;
      const repo = list.repos[index];
      emit({ type: 'progress', message: `Loading ${repo.name} (${index + 1} of ${total})…` });
      try {
        const result = await client.fetchRepo(repo, {
          onMergeCheck: () => emit({ type: 'progress', message: `Checking mergeability of ${repo.name}…` }),
        });
        cost += result.stats.cost;
        remaining = result.stats.remaining ?? remaining;
        results.set(repo.name, result.prs);
        emit({ type: 'repo', repo: repo.name, prs: result.prs });
      } catch (error) {
        if (error?.kind === 'rate_limited') {
          fatal ??= error;
          continue;
        }
        failed.add(repo.name);
        results.set(repo.name, previous?.prs.filter((pr) => pr.repo === repo.name) ?? []);
        emit({ type: 'repo_failed', repo: repo.name, error: failure(error) });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  if (fatal !== null) {
    throw fatal;
  }

  return {
    snapshot: {
      org,
      viewerLogin: list.viewerLogin,
      fetchedAt: now().toISOString(),
      prs: list.repos.flatMap((repo) => results.get(repo.name) ?? []),
      failedRepos: list.repos.map((repo) => repo.name).filter((name) => failed.has(name)),
    },
    stats: { cost, remaining, ms: now().getTime() - startedAt, repos: total },
  };
}
