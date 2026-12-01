import { derivePrState } from './lib/state.js';
import { buildView } from './lib/view.js';
import { loadPrefs, savePrefs, INTERVAL_OPTIONS_MIN } from './lib/prefs.js';
import { reconcileDone, notificationFor } from './lib/notify.js';
import { createLineParser, initialLiveState, beginRefresh, applyEvent, livePrs, affectsList } from './lib/live.js';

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
let live = initialLiveState(null);
let refreshing = false;
let timer = null;
let previousPending = null;
let renderQueued = false;
const collapsedRepos = new Set();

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

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const viewerLogin = () => live.snapshot?.viewerLogin ?? null;
const lastSuccessAt = () => (live.snapshot ? Date.parse(live.snapshot.fetchedAt) || null : null);
const currentView = () => buildView(livePrs(live).map((pr) => ({ pr, status: derivePrState(pr) })), prefs, viewerLogin(), Date.now());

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
  const at = lastSuccessAt();
  if (at) {
    $('updated').textContent = `Updated ${shortAge(Date.now() - at)} ago`;
  } else {
    $('updated').textContent = refreshing ? 'Loading…' : '';
  }
}

function problemText(problem) {
  const at = lastSuccessAt();
  const since = at ? ` Showing data from ${clock(at)}.` : '';
  switch (problem.kind) {
    case 'auth':
      return 'GitHub CLI is not authenticated. Run "gh auth login" and press Refresh.';
    case 'stopped':
      return `The review-queue process is not running. Start it with "gh review-queue --org ${org}".`;
    case 'transient':
      return `GitHub did not respond.${since}`;
    case 'rate_limited':
      return `GitHub rate limit reached.${since} Next refresh after ${clock(problem.resetAt)}.`;
    case 'partial':
      return `Could not load ${problem.repos.join(', ')}. Showing their previous data.`;
    default:
      return `GitHub returned an error: ${problem.message}.${since}`;
  }
}

function fillSelect(select, options, value) {
  const values = new Set(options.map((option) => option.value));
  const all = values.has(value) ? options : [...options, { value, label: value.replace(/^team:(.*)$/, '$1 (team)') }];
  const signature = all.map((option) => `${option.value}\u0000${option.label}`).join('\u0001');
  if (select.dataset.signature === signature) {
    select.value = value;
    return;
  }
  select.dataset.signature = signature;
  select.replaceChildren(...all.map((option) => {
    const node = el('option', { text: option.label });
    node.value = option.value;
    return node;
  }));
  select.value = value;
}

function renderRow(row, showRepo) {
  const head = el('div', { className: 'pr-head' });
  if (showRepo) {
    head.append(el('span', { className: 'repo-tag', text: row.repo }));
  }
  head.append(
    link(row.url, `#${row.number}`, row.id, row.isNew),
    el('span', { className: 'pr-title' }, [link(row.url, row.title, row.id, row.isNew)]),
  );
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
  if (view.total === 0) {
    list.replaceChildren(live.snapshot ? el('p', { className: 'empty', text: 'No open pull requests match these filters.' }) : '');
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
    details.open = !collapsedRepos.has(group.repo);
    details.addEventListener('toggle', () => {
      if (details.open) {
        collapsedRepos.delete(group.repo);
      } else {
        collapsedRepos.add(group.repo);
      }
    });
    return details;
  }));
}

function render() {
  const view = currentView();
  const title = `Review queue · ${org}`;
  const newCount = view.newIds.length;

  document.title = newCount > 0 ? `(${newCount}) ${title}` : title;
  $('title').textContent = title;
  $('new-count').textContent = `${newCount} new for you`;
  $('new-count').hidden = newCount === 0;
  $('mark-seen').hidden = newCount === 0;
  $('enable-notifications').hidden = !('Notification' in window) || Notification.permission !== 'default';
  $('my-queue').disabled = !viewerLogin();
  $('refresh').disabled = refreshing;
  renderProgress();

  fillSelect($('f-reviewer'), [{ value: '__all__', label: 'All' }, { value: '__none__', label: '(no reviewer)' }, ...view.options.reviewers], prefs.reviewer);
  fillSelect($('f-author'), [{ value: '__all__', label: 'All' }, ...view.options.authors.map((a) => ({ value: a, label: a }))], prefs.author);
  fillSelect($('f-repo'), [{ value: '__all__', label: 'All' }, ...view.options.repos.map((r) => ({ value: r, label: r }))], prefs.repo);
  $('sort').value = prefs.sort;
  $('view').value = prefs.group ? 'repo' : 'list';

  $('banner').hidden = live.problem === null;
  $('banner').textContent = live.problem ? problemText(live.problem) : '';

  renderUpdated();
  renderList(view);
}

function renderProgress() {
  $('progress').hidden = live.progress === null;
  $('progress-text').textContent = live.progress ?? '';
}

function scheduleRender() {
  if (!renderQueued) {
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }
}

function notify(ids, prs) {
  if (ids.length === 0 || !('Notification' in window) || Notification.permission !== 'granted') {
    return;
  }
  const byId = new Map(prs.map((pr) => [pr.id, pr]));
  for (const id of ids) {
    const { title, body, tag } = notificationFor(byId.get(id));
    const notification = new Notification(title, { body, tag });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  }
}

function onDone(done) {
  const step = reconcileDone({ previousPending, done, seen: prefs.seen });
  previousPending = step.previousPending;
  prefs.seen = step.seen;
  persist();
  notify(step.notifyIds, done.snapshot.prs);
}

function handleEvent(event) {
  live = applyEvent(live, event);
  if (event.type === 'done' && event.snapshot) {
    onDone(event);
  }
  if (affectsList(event)) {
    scheduleRender();
  } else {
    renderProgress();
  }
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => refresh('auto'), prefs.intervalMin * 60000);
}

async function refresh(trigger) {
  if (refreshing) {
    return;
  }
  refreshing = true;
  clearTimeout(timer);
  live = beginRefresh(live);
  render();
  try {
    const response = await fetch(`/api/refresh?trigger=${trigger}`, { cache: 'no-store' });
    if (!response.ok || !response.body) {
      handleEvent({ type: 'error', error: { kind: 'unknown', message: `HTTP ${response.status}` } });
    } else {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createLineParser(handleEvent);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
      if (live.progress !== null) {
        handleEvent({ type: 'error', error: { kind: 'stopped' } });
      }
    }
  } catch {
    handleEvent({ type: 'error', error: { kind: 'stopped' } });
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
    refresh('auto');
  });
  $('refresh').addEventListener('click', () => refresh('manual'));
  $('enable-notifications').addEventListener('click', async () => {
    try {
      await Notification.requestPermission();
    } finally {
      render();
    }
  });
  $('mark-seen').addEventListener('click', () => markSeen(currentView().newIds));
  $('my-queue').addEventListener('click', () => {
    if (viewerLogin()) {
      prefs.reviewer = viewerLogin();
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
  $('view').addEventListener('change', (event) => {
    prefs.group = event.target.value === 'repo';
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
  try {
    const response = await fetch('/api/snapshot', { cache: 'no-store' });
    if (response.status === 200) {
      const snapshot = await response.json();
      live = initialLiveState(snapshot);
    }
  } catch {
    live = initialLiveState(null);
  }
  render();
  setInterval(renderUpdated, UPDATED_TICK_MS);
  refresh('auto');
}

boot();
