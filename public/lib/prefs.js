/** @typedef {import('./view.js').Prefs} Prefs */

export const INTERVAL_OPTIONS_MIN = [1, 2, 5, 10, 15, 30];
export const DEFAULT_INTERVAL_MIN = 5;
const STORAGE_KEY = 'ghReviewQueue.prefs.v1';
const SORTS = ['oldest', 'newest', 'repo'];

/** @type {Readonly<Prefs>} */
export const DEFAULT_PREFS = Object.freeze({
  intervalMin: DEFAULT_INTERVAL_MIN,
  reviewer: '__all__',
  author: '__all__',
  repo: '__all__',
  sort: 'oldest',
  group: true,
  seen: Object.freeze([]),
});

const isText = (value) => typeof value === 'string' && value.length > 0;

/**
 * @param {{getItem(key: string): string|null}|null} storage
 * @returns {Prefs}
 */
export function loadPrefs(storage) {
  let stored = {};
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    stored = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    stored = {};
  }
  return {
    intervalMin: INTERVAL_OPTIONS_MIN.includes(stored.intervalMin) ? stored.intervalMin : DEFAULT_PREFS.intervalMin,
    reviewer: isText(stored.reviewer) ? stored.reviewer : DEFAULT_PREFS.reviewer,
    author: isText(stored.author) ? stored.author : DEFAULT_PREFS.author,
    repo: isText(stored.repo) ? stored.repo : DEFAULT_PREFS.repo,
    sort: SORTS.includes(stored.sort) ? stored.sort : DEFAULT_PREFS.sort,
    group: typeof stored.group === 'boolean' ? stored.group : DEFAULT_PREFS.group,
    seen: Array.isArray(stored.seen) ? stored.seen.filter(isText) : [],
  };
}

/**
 * @param {{setItem(key: string, value: string): void}|null} storage
 * @param {Prefs} prefs
 * @returns {boolean} Whether the preferences were stored.
 */
export function savePrefs(storage, prefs) {
  try {
    if (!storage) {
      return false;
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string[]} seen
 * @param {Set<string>} openIds
 * @returns {string[]}
 */
export function pruneSeen(seen, openIds) {
  return seen.filter((id) => openIds.has(id));
}
