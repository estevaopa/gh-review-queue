import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLineParser, initialLiveState, beginRefresh, applyEvent, livePrs } from '../public/lib/live.js';
import { makePr } from './helpers.js';

const pr = (repo, n) => makePr({ id: `${repo}_${n}`, key: `${repo}#${n}`, repo, number: n });
const snapshotOf = (prs, failedRepos = []) => ({ org: 'acme', viewerLogin: 'ana', fetchedAt: '2026-12-01T12:00:00.000Z', prs, failedRepos });

test('parser joins lines split across chunks', () => {
  const events = [];
  const parser = createLineParser((event) => events.push(event));
  parser.push('{"type":"progress","mes');
  parser.push('sage":"x"}\n{"type":"repo",');
  parser.push('"repo":"a","prs":[]}\n');
  assert.deepEqual(events, [{ type: 'progress', message: 'x' }, { type: 'repo', repo: 'a', prs: [] }]);
  parser.push('{"type":"done","snapshot":null,"cached":true}');
  assert.equal(events.length, 2);
  parser.end();
  assert.deepEqual(events[2], { type: 'done', snapshot: null, cached: true });
  parser.push('garbage\n');
  assert.equal(events.length, 3);
});

test('initial state from a snapshot groups PRs by repo', () => {
  const state = initialLiveState(snapshotOf([pr('a', 1), pr('b', 2), pr('a', 3)]));
  assert.deepEqual([...state.repos.keys()], ['a', 'b']);
  assert.deepEqual(livePrs(state).map((p) => p.id), ['a_1', 'a_3', 'b_2']);
  assert.equal(state.progress, null);
  assert.equal(initialLiveState(null).snapshot, null);
});

test('repo event replaces that repo only', () => {
  const state = applyEvent(initialLiveState(snapshotOf([pr('a', 1), pr('b', 2)])), { type: 'repo', repo: 'a', prs: [pr('a', 9)] });
  assert.deepEqual(livePrs(state).map((p) => p.id), ['a_9', 'b_2']);
});

test('done drops repos that are gone and keeps the new snapshot', () => {
  let state = initialLiveState(snapshotOf([pr('a', 1), pr('b', 2)]));
  state = applyEvent(state, { type: 'progress', message: 'Loading a (1 of 1)…' });
  const next = snapshotOf([pr('a', 1)]);
  state = applyEvent(state, { type: 'done', snapshot: next, cached: false });
  assert.deepEqual([...state.repos.keys()], ['a']);
  assert.equal(state.snapshot, next);
  assert.equal(state.progress, null);
  assert.equal(state.problem, null);
});

test('done with failed repos sets a partial problem', () => {
  const state = applyEvent(initialLiveState(null), { type: 'done', snapshot: snapshotOf([pr('a', 1)], ['b', 'c']), cached: false });
  assert.deepEqual(state.problem, { kind: 'partial', repos: ['b', 'c'] });
});

test('repo_failed is remembered until done', () => {
  const state = applyEvent(initialLiveState(null), { type: 'repo_failed', repo: 'b', error: { kind: 'transient', message: 'x' } });
  assert.deepEqual(state.failedRepos, ['b']);
});

test('error clears progress and keeps repos', () => {
  let state = initialLiveState(snapshotOf([pr('a', 1)]));
  state = applyEvent(state, { type: 'progress', message: 'Loading a (1 of 1)…' });
  state = applyEvent(state, { type: 'error', error: { kind: 'rate_limited', message: 'GitHub rate limit reached', resetAt: 5 } });
  assert.equal(state.progress, null);
  assert.deepEqual(state.problem, { kind: 'rate_limited', message: 'GitHub rate limit reached', resetAt: 5 });
  assert.deepEqual(livePrs(state).map((p) => p.id), ['a_1']);
});

test('beginRefresh resets progress and failed repos and keeps the problem', () => {
  let state = applyEvent(initialLiveState(null), { type: 'repo_failed', repo: 'b', error: { kind: 'transient', message: 'x' } });
  state = applyEvent(state, { type: 'error', error: { kind: 'transient', message: 'y' } });
  state = beginRefresh(state);
  assert.equal(state.progress, 'Loading repositories…');
  assert.deepEqual(state.failedRepos, []);
  assert.equal(state.problem.kind, 'transient');
});

test('applyEvent does not mutate the previous state', () => {
  const before = initialLiveState(snapshotOf([pr('a', 1)]));
  applyEvent(before, { type: 'repo', repo: 'b', prs: [pr('b', 1)] });
  assert.deepEqual([...before.repos.keys()], ['a']);
});

test('only events that change the pull requests on screen need a list render', async () => {
  const { affectsList } = await import('../public/lib/live.js');
  assert.equal(affectsList({ type: 'progress', message: 'x' }), false);
  assert.equal(affectsList({ type: 'repo_failed', repo: 'a', error: {} }), false);
  assert.equal(affectsList({ type: 'repo', repo: 'a', prs: [] }), true);
  assert.equal(affectsList({ type: 'done', snapshot: null, cached: true }), true);
  assert.equal(affectsList({ type: 'error', error: { kind: 'transient' } }), true);
});
