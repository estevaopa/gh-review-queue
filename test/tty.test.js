import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderText, renderJson, runTerminal, prefsFromOptions, viewFor, clean } from '../src/tty.js';
import { formatClock } from '../src/hub.js';
import { makePr, review } from './helpers.js';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const FETCHED = '2026-11-30T12:00:00Z';
const user = (name) => ({ kind: 'user', name });
const OPTIONS = {
  org: 'acme', watch: false, intervalMin: 5, json: false, mine: false, reviewer: null, noReviewer: false,
  author: null, repo: null, sort: 'oldest', flat: false,
};
const options = (o = {}) => ({ ...OPTIONS, ...o });
const snapshot = (prs, o = {}) => ({ org: 'acme', viewerLogin: 'ana', fetchedAt: FETCHED, prs, failedRepos: [], ...o });
const render = (prs, o = {}, renderOptions = {}) => {
  const snap = snapshot(prs);
  const seen = o.seen ?? prs.map((pr) => pr.id);
  return renderText(viewFor(snap, options(o), seen, NOW), { ...snap, failures: o.failures ?? [] }, renderOptions);
};

const PRS = [
  makePr({
    id: 'A', key: 'api#12', repo: 'api', number: 12, title: 'Fix login redirect', author: 'joao',
    createdAt: '2026-11-27T12:00:00Z', reviews: [review('maria', 'APPROVED', '2026-11-28T00:00:00Z')],
  }),
  makePr({
    id: 'B', key: 'api#15', repo: 'api', number: 15, title: 'Bump axios', author: 'bia',
    createdAt: '2026-11-29T12:00:00Z', ci: 'PENDING', reviews: [review('maria', 'APPROVED', '2026-11-29T13:00:00Z')],
  }),
  makePr({
    id: 'C', key: 'web#88', repo: 'web', number: 88, title: 'Add audit log', author: 'pedro', ci: 'FAILURE',
    createdAt: '2026-11-24T12:00:00Z', pendingReviewers: [user('ana'), { kind: 'team', name: 'core' }],
  }),
];

test('renderText groups by repository with a header, a summary and two lines per PR', () => {
  assert.equal(render(PRS), [
    `acme · 3 open PRs · fetched ${formatClock(Date.parse(FETCHED))}`,
    'Ready to merge 1 · Approved, blocked 1 · Awaiting review 1',
    '',
    'api (2)',
    '  #12  Ready to merge     Fix login redirect  3 d  ✓',
    '       by joao · no repo rule · approved: maria',
    '  #15  Approved, blocked  Bump axios          1 d  …',
    '       by bia · CI running · no repo rule · approved: maria',
    '',
    'web (1)',
    '  #88  Awaiting review    Add audit log       6 d  ✗',
    '       by pedro · no repo rule · pending: ana, core (team)',
    '',
  ].join('\n'));
});

test('renderText tags unseen review requests for the viewer as new', () => {
  const output = render(PRS, { seen: [] });
  assert.match(output, /\n1 new review request for you\n/);
  assert.match(output, /#88[^\n]*\n {7}new · by pedro/);
});

test('renderText flat view shows repo#number and no group headers', () => {
  const lines = render(PRS, { flat: true, sort: 'newest' }).split('\n');
  assert.equal(lines[3], '  api#15  Approved, blocked  Bump axios          1 d  …');
  assert.equal(lines[5], '  api#12  Ready to merge     Fix login redirect  3 d  ✓');
  assert.equal(lines[7], '  web#88  Awaiting review    Add audit log       6 d  ✗');
  assert.ok(!lines.includes('api (2)'));
});

test('renderText cuts titles to the terminal width', () => {
  const long = makePr({ title: 'A very long pull request title that does not fit in a narrow terminal', createdAt: '2026-11-29T12:00:00Z' });
  const line = render([long], {}, { width: 60 }).split('\n')[4];
  assert.equal(line.length, 59);
  assert.equal(line, '  #1  No reviewer        A very long pull request…   1 d  ✓');
  const unlimited = render([long]).split('\n')[4];
  assert.match(unlimited, /narrow terminal  1 d  ✓$/);
});

test('renderText counts filtered PRs, reports failed repositories and empty results', () => {
  const filtered = render(PRS, { repo: 'web', failures: [{ repo: 'docs', message: 'HTTP 502' }] });
  assert.match(filtered, /^acme · showing 1 of 3 open PRs · /);
  assert.match(filtered, /\nCould not load docs: HTTP 502\n/);
  assert.match(render(PRS, { author: 'nobody' }), /\nNo pull requests match the filters\.\n$/);
  assert.match(render([]), /^acme · 0 open PRs · .*\n\nNo open pull requests\.\n$/);
  assert.match(render([PRS[0]]), /^acme · 1 open PR · /);
});

test('renderText without color has no escape sequences; with color it adds styles and links', () => {
  assert.ok(!render(PRS).includes('\x1b'));
  const colored = render(PRS, {}, { color: true });
  assert.ok(colored.includes('\x1b]8;;https://github.com/acme/repo-a/pull/1\x1b\\#12\x1b]8;;\x1b\\'));
  assert.ok(colored.includes('\x1b[32mReady to merge'));
});

test('text from GitHub cannot inject terminal escape sequences', () => {
  assert.equal(clean('Fix\x1b[2J\x1b]8;;http://evil\x07 bug\n'), 'Fix[2J]8;;http://evil bug');
  const hostile = makePr({ title: 'Evil\x1b[31m title', author: 'x\x1by', pendingReviewers: [user('a\x07b')] });
  assert.ok(!render([hostile]).includes('\x1b'));
  assert.ok(!render([hostile]).includes('\x07'));
});

test('prefsFromOptions maps --mine, --reviewer, --no-reviewer, --flat and --sort', () => {
  assert.equal(prefsFromOptions(options({ mine: true }), 'ana', []).reviewer, 'ana');
  assert.equal(prefsFromOptions(options({ reviewer: 'team:core' }), 'ana', []).reviewer, 'team:core');
  assert.equal(prefsFromOptions(options({ noReviewer: true }), 'ana', []).reviewer, '__none__');
  assert.equal(prefsFromOptions(options(), 'ana', []).reviewer, '__all__');
  const prefs = prefsFromOptions(options({ flat: true, sort: 'repo', author: 'bob', repo: 'api' }), 'ana', ['X']);
  assert.deepEqual([prefs.group, prefs.sort, prefs.author, prefs.repo, prefs.seen], [false, 'repo', 'bob', 'api', ['X']]);
});

test('--mine keeps PRs waiting on the viewer, not on the viewer\'s teams', () => {
  const output = render([...PRS, makePr({ id: 'D', key: 'web#90', repo: 'web', number: 90, pendingReviewers: [{ kind: 'team', name: 'ana' }] })], { mine: true });
  assert.match(output, /showing 1 of 4 open PRs/);
  assert.match(output, /#88/);
});

test('renderJson lists the filtered rows with the snapshot metadata', () => {
  const snap = snapshot(PRS);
  const parsed = JSON.parse(renderJson(viewFor(snap, options({ repo: 'api' }), [], NOW), snap, [{ repo: 'docs', message: 'HTTP 502' }]));
  assert.equal(parsed.org, 'acme');
  assert.equal(parsed.viewerLogin, 'ana');
  assert.equal(parsed.total, 3);
  assert.equal(parsed.shown, 2);
  assert.deepEqual(parsed.failures, [{ repo: 'docs', message: 'HTTP 502' }]);
  assert.deepEqual(parsed.prs.map((row) => [row.key, row.state]), [['api#12', 'ready'], ['api#15', 'approved_blocked']]);
});

const harness = (results, o = {}) => {
  const calls = { out: [], err: [], progress: [], bells: 0, clears: 0, sleeps: [], previous: [] };
  const queue = [...results];
  const deps = {
    client: { fetchRateLimitReset: async () => NOW + 30 * 60000 },
    runRefresh: async ({ previous, emit }) => {
      calls.previous.push(previous);
      emit({ type: 'progress', message: 'Loading repositories…' });
      const next = queue.shift();
      if (next instanceof Error || next?.kind) {
        throw next;
      }
      for (const failure of next.failures ?? []) {
        emit({ type: 'repo_failed', repo: failure.repo, error: { kind: 'transient', message: failure.message } });
      }
      return { snapshot: next.snapshot };
    },
    out: (text) => calls.out.push(text),
    err: (line) => calls.err.push(line),
    progress: (message) => calls.progress.push(message),
    bell: () => { calls.bells += 1; },
    clear: () => { calls.clears += 1; },
    sleep: async (ms) => {
      calls.sleeps.push(ms);
      if (calls.sleeps.length >= (o.rounds ?? 1)) {
        throw new Error('stop');
      }
    },
    now: () => NOW,
    ...o.deps,
  };
  return { deps, calls };
};

test('runTerminal --print refreshes once, shows progress, prints the queue and exits 0', async () => {
  const h = harness([{ snapshot: snapshot(PRS), failures: [{ repo: 'docs', message: 'HTTP 502' }] }]);
  assert.equal(await runTerminal({ ...h.deps, options: options() }), 0);
  assert.deepEqual(h.calls.progress, ['Loading repositories…', null]);
  assert.equal(h.calls.out.length, 1);
  assert.match(h.calls.out[0], /^acme · 3 open PRs/);
  assert.match(h.calls.out[0], /Could not load docs: HTTP 502/);
  assert.ok(!h.calls.out[0].includes('new'), 'print mode never tags PRs as new');
  assert.deepEqual([h.calls.bells, h.calls.clears, h.calls.sleeps.length], [0, 0, 0]);
});

test('runTerminal --json prints JSON', async () => {
  const h = harness([{ snapshot: snapshot(PRS) }]);
  assert.equal(await runTerminal({ ...h.deps, options: options({ json: true, mine: true }) }), 0);
  assert.deepEqual(JSON.parse(h.calls.out[0]).prs.map((row) => row.key), ['web#88']);
});

test('runTerminal reports a rate limit or a gh failure and exits 1', async () => {
  const limited = harness([{ kind: 'rate_limited', message: 'API rate limit exceeded', secondary: false }]);
  assert.equal(await runTerminal({ ...limited.deps, options: options() }), 1);
  assert.deepEqual(limited.calls.err, [`GitHub rate limit reached; it resets at ${formatClock(NOW + 30 * 60000)}.`]);
  assert.deepEqual(limited.calls.progress, ['Loading repositories…', null]);

  const auth = harness([{ kind: 'auth', message: 'HTTP 401' }]);
  assert.equal(await runTerminal({ ...auth.deps, options: options() }), 1);
  assert.deepEqual(auth.calls.err, ['GitHub CLI is not authenticated. Run "gh auth login" first.']);
});

test('runTerminal --watch redraws each interval, tags new review requests and rings the bell', async () => {
  const before = snapshot(PRS);
  const requested = makePr({ id: 'E', key: 'api#20', repo: 'api', number: 20, title: 'New work', pendingReviewers: [user('ana')] });
  const after = snapshot([...PRS, requested]);
  const h = harness([{ snapshot: before }, { snapshot: after }], { rounds: 2 });
  await assert.rejects(runTerminal({ ...h.deps, options: options({ watch: true, intervalMin: 2 }) }), /stop/);

  assert.deepEqual(h.calls.sleeps, [120000, 120000]);
  assert.equal(h.calls.clears, 2);
  assert.deepEqual(h.calls.previous, [null, before], 'the next refresh gets the previous snapshot');
  assert.ok(!h.calls.out[0].includes('new'), 'the first refresh only sets the baseline');
  assert.equal(h.calls.bells, 1);
  assert.match(h.calls.out[1], /\n1 new review request for you\n/);
  assert.match(h.calls.out[1], /#20  Awaiting review .*\n {7}new · by sam · no repo rule · pending: ana\n/);
  assert.doesNotMatch(h.calls.out[1], /#88[^\n]*\n {7}new/, 'requests already there at start are not new');
  assert.match(h.calls.out[1], new RegExp(`Next refresh at ${formatClock(NOW + 120000)} · Ctrl\\+C to stop\\n$`));
});

test('runTerminal --watch keeps the last queue on an error and waits for the rate limit reset', async () => {
  const h = harness([
    { snapshot: snapshot(PRS) },
    { kind: 'rate_limited', message: 'API rate limit exceeded', secondary: false },
  ], { rounds: 2 });
  await assert.rejects(runTerminal({ ...h.deps, options: options({ watch: true, intervalMin: 5 }) }), /stop/);
  assert.deepEqual(h.calls.sleeps, [300000, 30 * 60000]);
  assert.match(h.calls.out[1], /^GitHub rate limit reached; it resets at .*\nacme · 3 open PRs/);
});
