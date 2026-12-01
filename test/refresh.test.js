import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRefresh } from '../src/refresh.js';
import { makePr } from './helpers.js';

const NOW = () => new Date('2026-12-01T12:00:00Z');
const repo = (name, open = 1) => ({ owner: 'acme', name, open });
const prsOf = (name, count = 1) => Array.from({ length: count }, (_, i) => makePr({ id: `${name}_${i}`, key: `${name}#${i + 1}`, repo: name, number: i + 1 }));

const fakeClient = ({ repos, fetchRepo, listCost = 1 }) => ({
  listRepos: async () => ({ viewerLogin: 'ana', repos, stats: { cost: listCost, remaining: 4999 } }),
  fetchRepo: fetchRepo ?? (async ({ name }) => ({ prs: prsOf(name), stats: { cost: 1, remaining: 4990 } })),
});

const collect = () => {
  const events = [];
  return { events, emit: (event) => events.push(event) };
};

test('emits progress, repos and builds the snapshot', async () => {
  const { events, emit } = collect();
  const { snapshot } = await runRefresh({ client: fakeClient({ repos: [repo('a'), repo('b'), repo('c')] }), org: 'acme', previous: null, emit, now: NOW });
  assert.deepEqual(events[0], { type: 'progress', message: 'Loading repositories…' });
  const loading = events.filter((e) => e.type === 'progress').map((e) => e.message).slice(1);
  assert.deepEqual(loading, ['Loading a (1 of 3)…', 'Loading b (2 of 3)…', 'Loading c (3 of 3)…']);
  assert.deepEqual(events.filter((e) => e.type === 'repo').map((e) => e.repo).sort(), ['a', 'b', 'c']);
  assert.deepEqual(snapshot.prs.map((pr) => pr.repo), ['a', 'b', 'c']);
  assert.deepEqual(snapshot.failedRepos, []);
  assert.equal(snapshot.viewerLogin, 'ana');
  assert.equal(snapshot.org, 'acme');
  assert.equal(snapshot.fetchedAt, '2026-12-01T12:00:00.000Z');
});

test('starts repos in name order with at most 4 in flight', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const started = [];
  const fetchRepo = async ({ name }) => {
    started.push(name);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return { prs: prsOf(name), stats: { cost: 1, remaining: 1 } };
  };
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  await runRefresh({ client: fakeClient({ repos: names.map((n) => repo(n)), fetchRepo }), org: 'acme', previous: null, emit: () => {}, now: NOW });
  assert.equal(maxInFlight, 4);
  assert.deepEqual(started, names);
});

test('merge check emits its progress message', async () => {
  const { events, emit } = collect();
  const fetchRepo = async ({ name }, { onMergeCheck }) => {
    onMergeCheck();
    return { prs: prsOf(name), stats: { cost: 1, remaining: 1 } };
  };
  await runRefresh({ client: fakeClient({ repos: [repo('a')], fetchRepo }), org: 'acme', previous: null, emit, now: NOW });
  assert.ok(events.some((e) => e.type === 'progress' && e.message === 'Checking mergeability of a…'));
});

test('failed repo keeps previous PRs and is listed', async () => {
  const fetchRepo = async ({ name }) => {
    if (name === 'b') {
      throw { kind: 'transient', message: 'HTTP 502' };
    }
    return { prs: prsOf(name), stats: { cost: 1, remaining: 1 } };
  };
  const previous = { org: 'acme', viewerLogin: 'ana', fetchedAt: 'x', failedRepos: [], prs: [...prsOf('a'), ...prsOf('b', 2)] };
  const { events, emit } = collect();
  const { snapshot } = await runRefresh({ client: fakeClient({ repos: [repo('a'), repo('b'), repo('c')], fetchRepo }), org: 'acme', previous, emit, now: NOW });
  assert.deepEqual(events.find((e) => e.type === 'repo_failed'), { type: 'repo_failed', repo: 'b', error: { kind: 'transient', message: 'HTTP 502' } });
  assert.deepEqual(snapshot.prs.map((pr) => pr.id), ['a_0', 'b_0', 'b_1', 'c_0']);
  assert.deepEqual(snapshot.failedRepos, ['b']);

  const fresh = await runRefresh({ client: fakeClient({ repos: [repo('a'), repo('b')], fetchRepo }), org: 'acme', previous: null, emit: () => {}, now: NOW });
  assert.deepEqual(fresh.snapshot.prs.map((pr) => pr.repo), ['a']);
  assert.deepEqual(fresh.snapshot.failedRepos, ['b']);
});

test('rate limit in a repo rejects the refresh and starts no new repos', async () => {
  const started = [];
  const fetchRepo = async ({ name }) => {
    started.push(name);
    if (name === 'b') {
      throw { kind: 'rate_limited', message: 'API rate limit exceeded', secondary: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { prs: prsOf(name), stats: { cost: 1, remaining: 1 } };
  };
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  await assert.rejects(
    runRefresh({ client: fakeClient({ repos: names.map((n) => repo(n)), fetchRepo }), org: 'acme', previous: null, emit: () => {}, now: NOW }),
    (err) => err.kind === 'rate_limited',
  );
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
});

test('listRepos failure rejects', async () => {
  const client = { listRepos: async () => { throw { kind: 'transient', message: 'HTTP 502' }; } };
  await assert.rejects(runRefresh({ client, org: 'acme', previous: null, emit: () => {}, now: NOW }), (err) => err.kind === 'transient');
});

test('stats sum the cost of every call and count the repos', async () => {
  const { stats } = await runRefresh({ client: fakeClient({ repos: [repo('a'), repo('b')], listCost: 2 }), org: 'acme', previous: null, emit: () => {}, now: NOW });
  assert.equal(stats.cost, 4);
  assert.equal(stats.repos, 2);
  assert.equal(stats.remaining, 4990);
});
