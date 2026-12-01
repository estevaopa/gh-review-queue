import { derivePrState } from './lib/state.js';
import { buildView } from './lib/view.js';
import { loadPrefs, savePrefs, INTERVAL_OPTIONS_MIN } from './lib/prefs.js';
import { reconcileRefresh, notificationFor } from './lib/notify.js';

const STATE_LABELS = {
  no_reviewer: 'No reviewer',
  awaiting_review: 'Awaiting review',
  changes_requested: 'Changes requested',
  approved_blocked: 'Approved, blocked',
  ready: 'Ready to merge',
};
const REASON_LABELS = {
  ci_failing: 'CI failing',
  ci_running: 'CI running',
  conflict: 'Merge conflict',
  github_blocked: 'Blocked by GitHub',
  merge_unknown: 'Mergeability pending',
};
const CI_LABELS = { success: 'CI ✓', failure: 'CI ✗', pending: 'CI …', none: '' };
const UPDATED_TICK_MS = 15000;

const storage = (() => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
})();
const prefs = loadPrefs(storage);
const $ = (id) => document.getElementById(id);

let org = '';
let snapshot = null;
let entries = [];
let lastSuccessAt = null;
let problem = null;
let refreshing = false;
let timer = null;
let previousPending = null;

/**
 * @param {string} tag
 * @param {{className?: string, text?: string}} [options]
 * @param {Node[]} [children]
 * @returns {HTMLElement}
 */
function el(tag, { className, text } = {}, children = []) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  node.append(...children);
  return node;
}

function link(url, text, id, isNew) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) {
    return el('span', { text });
  }
  const anchor = el('a', { text });
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener';
  if (isNew) {
    anchor.addEventListener('click', () => markSeen([id]));
  }
  return anchor;
}

function persist() {
  savePrefs(storage, prefs);
}

function markSeen(ids) {
  prefs.seen = [...new Set([...prefs.seen, ...ids])];
  persist();
  render();
}

function shortAge(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} min`;
  }
  return `${Math.floor(seconds / 3600)} h`;
}

function renderUpdated() {
  if (refreshing) {
    $('updated').textContent = snapshot ? 'Updating…' : 'Loading…';
  } else {
    $('updated').textContent = lastSuccessAt ? `Updated ${shortAge(Date.now() - lastSuccessAt)} ago` : '';
  }
}

function problemText() {
  const since = lastSuccessAt ? ` Showing data from ${new Date(lastSuccessAt).toLocaleTimeString()}.` : '';
  switch (problem.kind) {
    case 'auth':
      return 'GitHub CLI is not authenticated. Run "gh auth login" and press Refresh.';
    case 'stopped':
      return `The review-queue process is not running. Start it with "gh review-queue --org ${org}".`;
    case 'transient':
      return `GitHub did not respond.${since}`;
    default:
      return `GitHub returned an error: ${problem.message}.${since}`;
  }
}

function fillSelect(select, options, value) {
  const values = new Set(options.map((option) => option.value));
  const all = values.has(value) ? options : [...options, { value, label: value.replace(/^team:(.*)$/, '$1 (team)') }];
  select.replaceChildren(...all.map((option) => {
    const node = el('option', { text: option.label });
    node.value = option.value;
    return node;
  }));
  select.value = value;
}

function renderRow(row, showRepo) {
  const head = el('div', { className: 'pr-head' }, [
    link(row.url, showRepo ? row.key : `#${row.number}`, row.id, row.isNew),
    el('span', { className: 'pr-title' }, [link(row.url, row.title, row.id, row.isNew)]),
  ]);
  const meta = el('div', { className: 'pr-meta' }, [
    el('span', { text: `author: ${row.author}` }),
    el('span', { text: row.ageLabel }),
  ]);
  if (CI_LABELS[row.ci]) {
    meta.append(el('span', { className: `ci-${row.ci}`, text: CI_LABELS[row.ci] }));
  }
  const people = el('div', { className: 'pr-people' });
  for (const [label, names] of [['pending:', row.pending], ['approved:', row.approvedBy], ['changes requested:', row.changesBy]]) {
    if (names.length > 0) {
      people.append(el('span', { text: `${label} ${names.join(', ')}` }));
    }
  }
  const state = el('div', { className: 'pr-state' }, [el('span', { className: 'pill', text: STATE_LABELS[row.state] })]);
  for (const reason of row.reasons) {
    state.append(el('span', { className: 'tag', text: REASON_LABELS[reason] }));
  }
  if (row.noRepoRule) {
    state.append(el('span', { className: 'tag', text: 'no repo rule' }));
  }
  if (row.isNew) {
    state.append(el('span', { className: 'badge-new', text: 'new' }));
  }
  const article = el('article', { className: `pr state-${row.state}${row.isNew ? ' is-new' : ''}` }, [head, meta]);
  if (people.childElementCount > 0) {
    article.append(people);
  }
  article.append(state);
  return article;
}

function renderList(view) {
  const list = $('list');
  if (!snapshot) {
    list.replaceChildren();
    return;
  }
  if (view.shown === 0) {
    list.replaceChildren(el('p', { className: 'empty', text: 'No open pull requests match these filters.' }));
    return;
  }
  list.replaceChildren(...view.groups.map((group) => {
    const rows = group.rows.map((row) => renderRow(row, group.repo === null));
    if (group.repo === null) {
      return el('div', {}, rows);
    }
    const details = el('details', { className: 'group' }, [
      el('summary', {}, [document.createTextNode(`${group.repo} `), el('span', { className: 'count', text: `(${group.rows.length})` })]),
      ...rows,
    ]);
    details.open = true;
    return details;
  }));
}

function render() {
  const viewerLogin = snapshot?.viewerLogin ?? null;
  const view = buildView(entries, prefs, viewerLogin, Date.now());
  const title = `Review queue · ${org}`;
  const newCount = view.newIds.length;

  document.title = newCount > 0 ? `(${newCount}) ${title}` : title;
  $('title').textContent = title;
  $('new-count').textContent = `${newCount} new for you`;
  $('new-count').hidden = newCount === 0;
  $('mark-seen').hidden = newCount === 0;
  $('enable-notifications').hidden = !('Notification' in window) || Notification.permission !== 'default';
  $('my-queue').disabled = !viewerLogin;
  $('refresh').disabled = refreshing;

  fillSelect($('f-reviewer'), [{ value: '__all__', label: 'All' }, { value: '__none__', label: '(no reviewer)' }, ...view.options.reviewers], prefs.reviewer);
  fillSelect($('f-author'), [{ value: '__all__', label: 'All' }, ...view.options.authors.map((a) => ({ value: a, label: a }))], prefs.author);
  fillSelect($('f-repo'), [{ value: '__all__', label: 'All' }, ...view.options.repos.map((r) => ({ value: r, label: r }))], prefs.repo);
  $('sort').value = prefs.sort;
  $('group').checked = prefs.group;

  $('banner').hidden = problem === null;
  $('banner').textContent = problem ? problemText() : '';
  $('truncated').hidden = !snapshot?.truncated;
  $('truncated').textContent = snapshot?.truncated
    ? `Showing the first ${snapshot.prs.length} of ${snapshot.total} open pull requests (GitHub search limit).`
    : '';

  renderUpdated();
  renderList(view);
}

function notify(ids) {
  if (!('Notification' in window) || Notification.permission !== 'granted') {
    return;
  }
  const byId = new Map(snapshot.prs.map((pr) => [pr.id, pr]));
  for (const id of ids) {
    const { title, body, tag } = notificationFor(byId.get(id));
    const notification = new Notification(title, { body, tag });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  }
}

function applySnapshot(next) {
  snapshot = next;
  lastSuccessAt = Date.parse(next.fetchedAt) || Date.now();
  entries = next.prs.map((pr) => ({ pr, status: derivePrState(pr) }));
  const step = reconcileRefresh({ previousPending, seen: prefs.seen, prs: next.prs, viewerLogin: next.viewerLogin });
  previousPending = step.pending;
  prefs.seen = step.seen;
  persist();
  notify(step.notifyIds);
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(refresh, prefs.intervalMin * 60000);
}

async function refresh() {
  if (refreshing) {
    return;
  }
  refreshing = true;
  clearTimeout(timer);
  render();
  try {
    const response = await fetch('/api/snapshot', { cache: 'no-store' });
    const body = await response.json().catch(() => null);
    if (response.ok && Array.isArray(body?.prs)) {
      applySnapshot(body);
      problem = null;
    } else {
      problem = body?.error ?? { kind: 'unknown', message: `HTTP ${response.status}` };
    }
  } catch {
    problem = { kind: 'stopped' };
  } finally {
    refreshing = false;
    render();
    schedule();
  }
}

function bindControls() {
  $('interval').replaceChildren(...INTERVAL_OPTIONS_MIN.map((minutes) => {
    const option = el('option', { text: `${minutes} min` });
    option.value = String(minutes);
    return option;
  }));
  $('interval').value = String(prefs.intervalMin);
  $('interval').addEventListener('change', (event) => {
    prefs.intervalMin = Number(event.target.value);
    persist();
    refresh();
  });
  $('refresh').addEventListener('click', () => refresh());
  $('enable-notifications').addEventListener('click', async () => {
    try {
      await Notification.requestPermission();
    } finally {
      render();
    }
  });
  $('mark-seen').addEventListener('click', () => {
    markSeen(buildView(entries, prefs, snapshot?.viewerLogin ?? null, Date.now()).newIds);
  });
  $('my-queue').addEventListener('click', () => {
    if (snapshot?.viewerLogin) {
      prefs.reviewer = snapshot.viewerLogin;
      persist();
      render();
    }
  });
  for (const [id, key] of [['f-reviewer', 'reviewer'], ['f-author', 'author'], ['f-repo', 'repo'], ['sort', 'sort']]) {
    $(id).addEventListener('change', (event) => {
      prefs[key] = event.target.value;
      persist();
      render();
    });
  }
  $('group').addEventListener('change', (event) => {
    prefs.group = event.target.checked;
    persist();
    render();
  });
}

async function boot() {
  bindControls();
  try {
    org = (await (await fetch('/api/config')).json()).org ?? '';
  } catch {
    org = '';
  }
  render();
  setInterval(renderUpdated, UPDATED_TICK_MS);
  refresh();
}

boot();
