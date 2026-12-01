/** @typedef {import('../public/lib/types.js').Snapshot} Snapshot */

export const AUTO_REFRESH_GAP_MS = 60000;
export const SECONDARY_PAUSE_MS = 300000;

/**
 * @param {number} ms Epoch milliseconds.
 * @returns {string} Local hour and minute.
 */
export function formatClock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const failure = (error) => ({ kind: error?.kind ?? 'unknown', message: error?.message ?? String(error) });

/**
 * Owns the process's refreshes: keeps the last snapshot, shares the refresh in progress with
 * every subscriber (replaying what was already emitted), answers automatic requests from the
 * cache within AUTO_REFRESH_GAP_MS, and stops calling GitHub while the rate limit is exhausted.
 *
 * @param {{
 *   client: {fetchRateLimitReset(): Promise<number|null>},
 *   org: string,
 *   runRefresh: (options: {client: object, org: string, previous: Snapshot|null, emit: (event: object) => void}) => Promise<{snapshot: Snapshot, stats: {cost: number, remaining: number|null, ms: number, repos: number}}>,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options
 */
export function createRefreshHub({ client, org, runRefresh, now = () => Date.now(), log = console.log }) {
  let latest = null;
  let lastDoneAt = null;
  let pausedUntil = 0;
  let current = null;

  const pauseEvent = () => ({ type: 'error', error: { kind: 'rate_limited', message: 'GitHub rate limit reached', resetAt: pausedUntil } });

  async function settle(run, outcome) {
    try {
      const { snapshot, stats } = await outcome;
      latest = snapshot;
      lastDoneAt = now();
      log(`[review-queue] ${snapshot.prs.length} PRs in ${stats.repos} repos, ${(stats.ms / 1000).toFixed(1)} s, ${stats.cost} points, ${stats.remaining} left`);
      current = null;
      run.broadcast({ type: 'done', snapshot, cached: false });
    } catch (error) {
      if (error?.kind === 'rate_limited') {
        const reset = error.secondary ? null : await client.fetchRateLimitReset();
        pausedUntil = reset ?? now() + SECONDARY_PAUSE_MS;
        log(`[review-queue] GitHub rate limit reached; pausing until ${formatClock(pausedUntil)}`);
        current = null;
        run.broadcast(pauseEvent());
      } else {
        current = null;
        run.broadcast({ type: 'error', error: failure(error) });
      }
    }
  }

  function start(listener) {
    const run = {
      events: [],
      listeners: new Set([listener]),
      broadcast(event) {
        run.events.push(event);
        for (const each of [...run.listeners]) {
          each(event);
        }
      },
    };
    current = run;
    settle(run, runRefresh({ client, org, previous: latest, emit: (event) => run.broadcast(event) }));
    return run;
  }

  return {
    /**
     * @param {'auto'|'manual'} trigger
     * @param {(event: object) => void} listener
     * @returns {() => void} Stops delivery to this listener; the refresh itself continues.
     */
    subscribe(trigger, listener) {
      if (now() < pausedUntil) {
        listener(pauseEvent());
        return () => {};
      }
      if (current) {
        const run = current;
        for (const event of run.events) {
          listener(event);
        }
        run.listeners.add(listener);
        return () => run.listeners.delete(listener);
      }
      if (trigger !== 'manual' && latest && lastDoneAt !== null && now() - lastDoneAt < AUTO_REFRESH_GAP_MS) {
        listener({ type: 'done', snapshot: latest, cached: true });
        return () => {};
      }
      const run = start(listener);
      return () => run.listeners.delete(listener);
    },

    /** @returns {Snapshot|null} */
    latest() {
      return latest;
    },
  };
}
