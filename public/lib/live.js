/** @typedef {import('./types.js').NormalizedPr} NormalizedPr */
/** @typedef {import('./types.js').Snapshot} Snapshot */

/**
 * @typedef {object} LiveState
 * @property {Map<string, NormalizedPr[]>} repos Pull requests on screen, by repository.
 * @property {Snapshot|null} snapshot Last complete refresh.
 * @property {string|null} progress Action in progress, or null when idle.
 * @property {string[]} failedRepos Repositories that failed in the refresh in progress.
 * @property {{kind: string, message?: string, resetAt?: number, repos?: string[]}|null} problem
 */

/**
 * Splits a newline-delimited JSON stream into events, across chunk boundaries.
 *
 * @param {(event: object) => void} onEvent
 * @returns {{push(text: string): void, end(): void}}
 */
export function createLineParser(onEvent) {
  let buffer = '';
  const emit = (line) => {
    if (!line.trim()) {
      return;
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    onEvent(event);
  };
  return {
    push(text) {
      buffer += text;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        emit(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    end() {
      emit(buffer);
      buffer = '';
    },
  };
}

function groupByRepo(prs) {
  const repos = new Map();
  for (const pr of prs) {
    if (!repos.has(pr.repo)) {
      repos.set(pr.repo, []);
    }
    repos.get(pr.repo).push(pr);
  }
  return repos;
}

/**
 * @param {Snapshot|null} snapshot
 * @returns {LiveState}
 */
export function initialLiveState(snapshot) {
  return {
    repos: groupByRepo(snapshot?.prs ?? []),
    snapshot,
    progress: null,
    failedRepos: [],
    problem: null,
  };
}

/**
 * @param {LiveState} state
 * @returns {LiveState}
 */
export function beginRefresh(state) {
  return { ...state, progress: 'Loading repositories…', failedRepos: [] };
}

/**
 * @param {LiveState} state
 * @param {object} event One event of the refresh stream.
 * @returns {LiveState}
 */
export function applyEvent(state, event) {
  switch (event.type) {
    case 'progress':
      return { ...state, progress: event.message };
    case 'repo': {
      const repos = new Map(state.repos);
      repos.set(event.repo, event.prs);
      return { ...state, repos };
    }
    case 'repo_failed':
      return { ...state, failedRepos: [...state.failedRepos, event.repo] };
    case 'done': {
      const failed = event.snapshot?.failedRepos ?? [];
      return {
        ...state,
        repos: groupByRepo(event.snapshot?.prs ?? []),
        snapshot: event.snapshot,
        progress: null,
        problem: failed.length > 0 ? { kind: 'partial', repos: failed } : null,
      };
    }
    case 'error':
      return { ...state, progress: null, problem: event.error };
    default:
      return state;
  }
}

/**
 * @param {LiveState} state
 * @returns {NormalizedPr[]}
 */
export function livePrs(state) {
  return [...state.repos.values()].flat();
}

/**
 * @param {object} event One event of the refresh stream.
 * @returns {boolean} Whether the event changes the pull requests or notices on screen; progress only moves the strip.
 */
export function affectsList(event) {
  return event.type === 'repo' || event.type === 'done' || event.type === 'error';
}
