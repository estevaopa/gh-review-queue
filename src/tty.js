import { derivePrState } from '../public/lib/state.js';
import { buildView } from '../public/lib/view.js';
import { DEFAULT_PREFS } from '../public/lib/prefs.js';
import { directPendingIds, reconcileRefresh } from '../public/lib/notify.js';
import { STATE_LABELS, REASON_LABELS } from '../public/lib/labels.js';
import { formatClock, SECONDARY_PAUSE_MS } from './hub.js';

/** @typedef {import('../public/lib/types.js').Snapshot} Snapshot */
/** @typedef {import('../public/lib/view.js').ViewModel} ViewModel */
/** @typedef {import('../public/lib/view.js').Row} Row */

/**
 * @typedef {object} TerminalOptions
 * @property {string} org
 * @property {boolean} watch Refresh and redraw every intervalMin minutes.
 * @property {number} intervalMin
 * @property {boolean} json
 * @property {boolean} mine
 * @property {string|null} reviewer A login or "team:<slug>".
 * @property {boolean} noReviewer
 * @property {string|null} author
 * @property {string|null} repo
 * @property {'oldest'|'newest'|'repo'} sort
 * @property {boolean} flat
 */

/** @typedef {{repo: string, message: string}} RepoFailure */

const SGR = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  magenta: [35, 39],
  cyan: [36, 39],
};
const STATE_COLORS = {
  ready: 'green',
  approved_blocked: 'yellow',
  changes_requested: 'red',
  awaiting_review: 'cyan',
  no_reviewer: 'magenta',
};
const SUMMARY_ORDER = ['ready', 'approved_blocked', 'changes_requested', 'awaiting_review', 'no_reviewer'];
const CI_MARKS = { success: ['✓', 'green'], failure: ['✗', 'red'], pending: ['…', 'yellow'], none: ['', null] };
const STATE_WIDTH = Math.max(...Object.values(STATE_LABELS).map((label) => label.length));
const MIN_TITLE_WIDTH = 16;
const CLEAR_SCREEN = '\x1b[H\x1b[2J';

/**
 * Removes control characters, so text that comes from GitHub (titles, logins) cannot move the
 * cursor, recolor the terminal or forge a hyperlink.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function clean(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

/**
 * @param {boolean} enabled
 */
export function createStyle(enabled) {
  const style = {};
  for (const [name, [on, off]] of Object.entries(SGR)) {
    style[name] = (text) => (enabled && text ? `\x1b[${on}m${text}\x1b[${off}m` : text);
  }
  style.paint = (color, text) => (color ? style[color](text) : text);
  style.link = (text, url) => (enabled ? `\x1b]8;;${clean(url)}\x1b\\${text}\x1b]8;;\x1b\\` : text);
  return style;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`);

/**
 * @param {TerminalOptions} options
 * @param {string|null} viewerLogin
 * @param {string[]} seen
 * @returns {import('../public/lib/view.js').Prefs}
 */
export function prefsFromOptions(options, viewerLogin, seen) {
  let reviewer = DEFAULT_PREFS.reviewer;
  if (options.noReviewer) {
    reviewer = '__none__';
  } else if (options.mine && viewerLogin) {
    reviewer = viewerLogin;
  } else if (options.reviewer) {
    reviewer = options.reviewer;
  }
  return {
    ...DEFAULT_PREFS,
    reviewer,
    author: options.author ?? DEFAULT_PREFS.author,
    repo: options.repo ?? DEFAULT_PREFS.repo,
    sort: options.sort,
    group: !options.flat,
    seen,
  };
}

/**
 * @param {Snapshot} snapshot
 * @param {TerminalOptions} options
 * @param {string[]} seen
 * @param {number} now
 * @returns {ViewModel}
 */
export function viewFor(snapshot, options, seen, now) {
  const entries = snapshot.prs.map((pr) => ({ pr, status: derivePrState(pr) }));
  return buildView(entries, prefsFromOptions(options, snapshot.viewerLogin, seen), snapshot.viewerLogin, now);
}

function headerLines(view, info, style) {
  const count = view.shown === view.total
    ? plural(view.total, 'open PR')
    : `showing ${view.shown} of ${plural(view.total, 'open PR')}`;
  const lines = [`${style.bold(clean(info.org))} · ${count} · fetched ${formatClock(Date.parse(info.fetchedAt))}`];

  const counts = new Map();
  for (const row of view.groups.flatMap((group) => group.rows)) {
    counts.set(row.state, (counts.get(row.state) ?? 0) + 1);
  }
  const summary = SUMMARY_ORDER.filter((state) => counts.has(state))
    .map((state) => `${style.paint(STATE_COLORS[state], STATE_LABELS[state])} ${counts.get(state)}`);
  if (summary.length > 0) {
    lines.push(summary.join(' · '));
  }
  if (view.newIds.length > 0) {
    lines.push(style.bold(style.magenta(`${plural(view.newIds.length, 'new review request')} for you`)));
  }
  for (const failure of info.failures ?? []) {
    lines.push(style.yellow(`Could not load ${clean(failure.repo)}: ${clean(failure.message)}`));
  }
  return lines;
}

function detailParts(row, style) {
  const parts = [];
  if (row.isNew) {
    parts.push(style.bold(style.magenta('new')));
  }
  parts.push(`by ${clean(row.author)}`);
  parts.push(...row.reasons.map((reason) => style.yellow(REASON_LABELS[reason])));
  if (row.noRepoRule) {
    parts.push(style.dim('no repo rule'));
  }
  if (row.changesBy.length > 0) {
    parts.push(style.red(`changes requested: ${row.changesBy.map(clean).join(', ')}`));
  }
  if (row.approvedBy.length > 0) {
    parts.push(style.green(`approved: ${row.approvedBy.map(clean).join(', ')}`));
  }
  if (row.pending.length > 0) {
    parts.push(`pending: ${row.pending.map(clean).join(', ')}`);
  }
  return parts;
}

/**
 * Renders the view as two lines per pull request: reference, state, title, age and CI, then the
 * author, block reasons and reviewers. Titles are cut to fit `width` (Infinity: never cut).
 *
 * @param {ViewModel} view
 * @param {{org: string, fetchedAt: string, failures?: RepoFailure[]}} info
 * @param {{color?: boolean, width?: number}} [options]
 * @returns {string}
 */
export function renderText(view, info, { color = false, width = Infinity } = {}) {
  const style = createStyle(color);
  const lines = headerLines(view, info, style);
  lines.push('');

  if (view.shown === 0) {
    lines.push(view.total === 0 ? 'No open pull requests.' : 'No pull requests match the filters.');
    return `${lines.join('\n')}\n`;
  }

  const rows = view.groups.flatMap((group) => group.rows);
  const flat = view.groups.length === 1 && view.groups[0].repo === null;
  const ref = (row) => clean(flat ? `${row.repo}#${row.number}` : `#${row.number}`);
  const refWidth = Math.max(...rows.map((row) => ref(row).length));
  const ageWidth = Math.max(...rows.map((row) => row.ageLabel.length));
  const longestTitle = Math.max(...rows.map((row) => clean(row.title).length));
  const fixed = 2 + refWidth + 2 + STATE_WIDTH + 2 + 2 + ageWidth + 2 + 1;
  const titleWidth = Number.isFinite(width)
    ? Math.max(MIN_TITLE_WIDTH, Math.min(longestTitle, width - 1 - fixed))
    : longestTitle;
  const detailIndent = ' '.repeat(2 + refWidth + 2);

  view.groups.forEach((group, index) => {
    if (group.repo !== null) {
      if (index > 0) {
        lines.push('');
      }
      lines.push(`${style.bold(clean(group.repo))} ${style.dim(`(${group.rows.length})`)}`);
    }
    for (const row of group.rows) {
      const text = ref(row);
      const [mark, markColor] = CI_MARKS[row.ci];
      const line = [
        `  ${style.link(text, row.url)}${' '.repeat(refWidth - text.length)}`,
        style.paint(STATE_COLORS[row.state], STATE_LABELS[row.state].padEnd(STATE_WIDTH)),
        truncate(clean(row.title), titleWidth).padEnd(titleWidth),
        row.ageLabel.padStart(ageWidth),
        style.paint(markColor, mark),
      ].join('  ');
      lines.push(line.replace(/\s+$/, ''));
      lines.push(`${detailIndent}${detailParts(row, style).join(' · ')}`);
    }
  });
  return `${lines.join('\n')}\n`;
}

/**
 * @param {ViewModel} view
 * @param {Snapshot} snapshot
 * @param {RepoFailure[]} failures
 * @returns {string}
 */
export function renderJson(view, snapshot, failures) {
  return `${JSON.stringify({
    org: snapshot.org,
    viewerLogin: snapshot.viewerLogin,
    fetchedAt: snapshot.fetchedAt,
    failures,
    total: view.total,
    shown: view.shown,
    prs: view.groups.flatMap((group) => group.rows),
  }, null, 2)}\n`;
}

/**
 * Prints the review queue to the terminal: once (print and JSON modes) or every
 * `intervalMin` minutes until interrupted (watch mode). In watch mode the first refresh sets the
 * baseline; pull requests that later ask for the viewer's review are tagged "new" and ring the
 * terminal bell, like the page's notifications.
 *
 * @param {{
 *   client: {fetchRateLimitReset(): Promise<number|null>},
 *   options: TerminalOptions,
 *   runRefresh: (options: {client: object, org: string, previous: Snapshot|null, emit: (event: object) => void}) => Promise<{snapshot: Snapshot}>,
 *   out: (text: string) => void,
 *   err: (line: string) => void,
 *   progress?: (message: string|null) => void,
 *   color?: boolean,
 *   width?: () => number,
 *   bell?: () => void,
 *   clear?: () => void,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 * }} deps
 * @returns {Promise<number>} Exit code (print and JSON modes; watch mode only returns by throwing).
 */
export async function runTerminal({
  client,
  options,
  runRefresh,
  out,
  err,
  progress = () => {},
  color = false,
  width = () => Infinity,
  bell = () => {},
  clear = () => {},
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  now = () => Date.now(),
}) {
  const style = createStyle(color);
  let previous = null;

  async function refresh() {
    const failures = [];
    const emit = (event) => {
      if (event.type === 'progress') {
        progress(event.message);
      } else if (event.type === 'repo_failed') {
        failures.push({ repo: event.repo, message: event.error?.message ?? 'unknown error' });
      }
    };
    try {
      const { snapshot } = await runRefresh({ client, org: options.org, previous, emit });
      previous = snapshot;
      return { snapshot, failures };
    } finally {
      progress(null);
    }
  }

  async function describe(error) {
    if (error?.kind === 'rate_limited') {
      const reset = error.secondary ? null : await client.fetchRateLimitReset();
      const until = reset ?? now() + SECONDARY_PAUSE_MS;
      return { message: `GitHub rate limit reached; it resets at ${formatClock(until)}.`, until };
    }
    if (error?.kind === 'auth') {
      return { message: 'GitHub CLI is not authenticated. Run "gh auth login" first.', until: null };
    }
    return { message: `GitHub CLI failed: ${clean(error?.message ?? error)}`, until: null };
  }

  if (!options.watch) {
    let result;
    try {
      result = await refresh();
    } catch (error) {
      err((await describe(error)).message);
      return 1;
    }
    const { snapshot, failures } = result;
    const view = viewFor(snapshot, options, [...directPendingIds(snapshot.prs, snapshot.viewerLogin)], now());
    out(options.json
      ? renderJson(view, snapshot, failures)
      : renderText(view, { ...snapshot, failures }, { color, width: width() }));
    return 0;
  }

  const intervalMs = options.intervalMin * 60000;
  let previousPending = null;
  let seen = [];
  let lastBody = '';
  for (;;) {
    let wait = intervalMs;
    let body;
    try {
      const { snapshot, failures } = await refresh();
      const step = reconcileRefresh({ previousPending, seen, prs: snapshot.prs, viewerLogin: snapshot.viewerLogin });
      seen = previousPending === null ? [...step.pending] : step.seen;
      previousPending = step.pending;
      body = renderText(viewFor(snapshot, options, seen, now()), { ...snapshot, failures }, { color, width: width() });
      lastBody = body;
      if (step.notifyIds.length > 0) {
        bell();
      }
    } catch (error) {
      const { message, until } = await describe(error);
      if (until !== null) {
        wait = Math.max(wait, until - now());
      }
      body = `${style.yellow(message)}\n${lastBody}`;
    }
    clear();
    out(`${body}\n${style.dim(`Next refresh at ${formatClock(now() + wait)} · Ctrl+C to stop`)}\n`);
    await sleep(wait);
  }
}

export { CLEAR_SCREEN };
