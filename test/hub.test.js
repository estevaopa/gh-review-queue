import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRefreshHub, AUTO_REFRESH_GAP_MS, SECONDARY_PAUSE_MS, formatClock } from '../src/hub.js';

const T = Date.parse('2026-12-01T12:00:00Z');
const snapshotWith = (n) => ({ org: 'acme', viewerLogin: 'ana', fetchedAt: 'x', failedRepos: [], prs: Array.from({ length: n }, (_, i) => ({ id: `PR_${i}` })) });
const STATS = { cost: 5, remaining: 4990, ms: 1200, repos: 2 };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup({ reset = T + 900000 } = {}) {
  const clock = { now: T };
  const runs = [];
  const runRefresh = ({ emit, previous }) => new Promise((resolve, reject) => {
    runs.push({ emit, previous, resolve, reject });
  });
  const client = { resetCalls: 0, fetchRateLimitReset: async () => { client.resetCalls += 1; return reset; } };
  const logs = [];
  const hub = createRefreshHub({ client, org: 'acme', runRefresh, now: () => clock.now, log: (line) => logs.push(line) });
  const listen = (trigger) => {
    const events = [];
    const unsubscribe = hub.subscribe(trigger, (event) => events.push(event));
    return { events, unsubscribe };
  };
  return { clock, runs, client, logs, hub, listen };
}

test('first subscriber starts a refresh and gets done', async () => {
  const { runs, listen, hub } = setup();
  const a = listen('auto');
  assert.equal(runs.length, 1);
  runs[0].emit({ type: 'progress', message: 'Loading repositories…' });
  runs[0].resolve({ snapshot: snapshotWith(3), stats: STATS });
  await tick();
  assert.deepEqual(a.events.map((e) => e.type), ['progress', 'done']);
  assert.equal(a.events[1].cached, false);
  assert.equal(hub.latest().prs.length, 3);
});

test('late subscriber gets the replay and the rest', async () => {
  const { runs, listen } = setup();
  listen('auto');
  runs[0].emit({ type: 'progress', message: 'one' });
  runs[0].emit({ type: 'repo', repo: 'a', prs: [] });
  const late = listen('manual');
  runs[0].emit({ type: 'progress', message: 'three' });
  runs[0].resolve({ snapshot: snapshotWith(1), stats: STATS });
  await tick();
  assert.equal(runs.length, 1);
  assert.deepEqual(late.events.map((e) => e.message ?? e.type), ['one', 'repo', 'three', 'done']);
});

test('auto within 60 s gets the cached snapshot without a refresh', async () => {
  const { runs, listen, clock } = setup();
  listen('auto');
  runs[0].resolve({ snapshot: snapshotWith(2), stats: STATS });
  await tick();
  clock.now += AUTO_REFRESH_GAP_MS - 1;
  const b = listen('auto');
  assert.equal(runs.length, 1);
  assert.deepEqual(b.events, [{ type: 'done', snapshot: snapshotWith(2), cached: true }]);
});

test('auto after 60 s refreshes, manual within 60 s refreshes', async () => {
  const { runs, listen, clock } = setup();
  listen('auto');
  runs[0].resolve({ snapshot: snapshotWith(2), stats: STATS });
  await tick();
  listen('manual');
  assert.equal(runs.length, 2);
  runs[1].resolve({ snapshot: snapshotWith(2), stats: STATS });
  await tick();
  clock.now += AUTO_REFRESH_GAP_MS;
  listen('auto');
  assert.equal(runs.length, 3);
  assert.equal(runs[2].previous.prs.length, 2);
});

test('rate limit pauses until the GitHub reset', async () => {
  const { runs, listen, logs } = setup();
  const a = listen('auto');
  runs[0].reject({ kind: 'rate_limited', message: 'API rate limit exceeded', secondary: false });
  await tick();
  await tick();
  assert.deepEqual(a.events.at(-1), { type: 'error', error: { kind: 'rate_limited', message: 'GitHub rate limit reached', resetAt: T + 900000 } });
  assert.equal(logs.at(-1), `[review-queue] GitHub rate limit reached; pausing until ${formatClock(T + 900000)}`);
});

test('manual refresh during a rate-limit pause does not call GitHub', async () => {
  const { runs, listen, clock } = setup();
  listen('auto');
  runs[0].reject({ kind: 'rate_limited', message: 'limit', secondary: false });
  await tick();
  await tick();
  clock.now = T + 899999;
  const b = listen('manual');
  assert.equal(runs.length, 1);
  assert.equal(b.events.length, 1);
  assert.equal(b.events[0].error.kind, 'rate_limited');
  clock.now = T + 900000;
  listen('manual');
  assert.equal(runs.length, 2);
});

test('secondary rate limit pauses 5 minutes without asking for the reset', async () => {
  const { runs, listen, client } = setup();
  const a = listen('auto');
  runs[0].reject({ kind: 'rate_limited', message: 'secondary', secondary: true });
  await tick();
  await tick();
  assert.equal(a.events.at(-1).error.resetAt, T + SECONDARY_PAUSE_MS);
  assert.equal(client.resetCalls, 0);
});

test('reset lookup failure pauses 5 minutes', async () => {
  const { runs, listen } = setup({ reset: null });
  const a = listen('auto');
  runs[0].reject({ kind: 'rate_limited', message: 'limit', secondary: false });
  await tick();
  await tick();
  assert.equal(a.events.at(-1).error.resetAt, T + SECONDARY_PAUSE_MS);
});

test('other failures are reported and keep the latest snapshot', async () => {
  const { runs, listen, hub } = setup();
  listen('auto');
  runs[0].resolve({ snapshot: snapshotWith(4), stats: STATS });
  await tick();
  const b = listen('manual');
  runs[1].reject({ kind: 'transient', message: 'HTTP 502' });
  await tick();
  assert.deepEqual(b.events.at(-1), { type: 'error', error: { kind: 'transient', message: 'HTTP 502' } });
  assert.equal(hub.latest().prs.length, 4);
});

test('unsubscribe stops delivery but not the refresh', async () => {
  const { runs, listen, hub } = setup();
  const a = listen('auto');
  a.unsubscribe();
  runs[0].emit({ type: 'progress', message: 'x' });
  runs[0].resolve({ snapshot: snapshotWith(1), stats: STATS });
  await tick();
  assert.deepEqual(a.events, []);
  assert.equal(hub.latest().prs.length, 1);
});

test('log line after a refresh', async () => {
  const { runs, listen, logs } = setup();
  listen('auto');
  runs[0].resolve({ snapshot: snapshotWith(3), stats: STATS });
  await tick();
  assert.equal(logs.at(-1), '[review-queue] 3 PRs in 2 repos, 1.2 s, 5 points, 4990 left');
});
