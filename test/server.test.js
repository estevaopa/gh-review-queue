import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';

const publicDir = mkdtempSync(join(tmpdir(), 'rq-public-'));
mkdirSync(join(publicDir, 'lib'));
writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>x</title>');
writeFileSync(join(publicDir, 'lib', 'state.js'), 'export {};');
writeFileSync(join(publicDir, 'notes.txt'), 'secret');

const snapshot = { org: 'acme', viewerLogin: 'ana', fetchedAt: '2026-11-30T12:00:00.000Z', total: 0, truncated: false, prs: [] };
const client = {
  calls: 0,
  result: () => Promise.resolve({ snapshot, stats: { cost: 3, remaining: 4990, ms: 1200 } }),
  fetchSnapshot() {
    this.calls += 1;
    return this.result();
  },
};
const logs = [];
let server;
let port;

before(async () => {
  server = createServer({ client, org: 'acme', publicDir, log: (line) => logs.push(line) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(() => server.close());

const get = (path, host = `localhost:${port}`, extraHeaders = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host, ...extraHeaders } }, (res) => {
    let body = '';
    res.on('data', (part) => { body += part; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

test('GET / serves index.html as text/html', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/html/);
});

test('GET /lib/state.js serves JavaScript', async () => {
  const res = await get('/lib/state.js');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/javascript/);
});

test('path traversal and other extensions are 404', async () => {
  assert.equal((await get('/lib/../../package.json')).status, 404);
  assert.equal((await get('/lib/%2e%2e/%2e%2e/package.json')).status, 404);
  assert.equal((await get('/notes.txt')).status, 404);
  assert.equal((await get('/missing.js')).status, 404);
});

test('foreign Host header is rejected with 403 and no CORS header is sent', async () => {
  const res = await get('/api/snapshot', `evil.example:${port}`);
  assert.equal(res.status, 403);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal((await get('/', `127.0.0.1:${port}`)).status, 200);
});

test('GET /api/config returns the org', async () => {
  const res = await get('/api/config');
  assert.deepEqual(JSON.parse(res.body), { org: 'acme' });
});

test('GET /api/snapshot returns the snapshot and logs the refresh', async () => {
  const res = await get('/api/snapshot');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), snapshot);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(logs.at(-1), '[review-queue] 0 PRs in 1.2 s, 3 points, 4990 left');
});

test('GET /api/snapshot maps a client failure to 502', async () => {
  client.result = () => Promise.reject({ kind: 'transient', message: 'HTTP 502' });
  const res = await get('/api/snapshot');
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.body), { error: { kind: 'transient', message: 'HTTP 502' } });
});

test('concurrent snapshot requests share one fetch', async () => {
  let release;
  client.calls = 0;
  client.result = () => new Promise((resolve) => { release = () => resolve({ snapshot, stats: { cost: 1, remaining: 1, ms: 1 } }); });
  const both = Promise.all([get('/api/snapshot'), get('/api/snapshot')]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const [a, b] = await both;
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(client.calls, 1);
});

test('requests from other sites are rejected with 403', async () => {
  client.calls = 0;
  client.result = () => Promise.resolve({ snapshot, stats: { cost: 1, remaining: 1, ms: 1 } });
  assert.equal((await get('/api/snapshot', undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await get('/api/snapshot', undefined, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await get('/api/snapshot', undefined, { Origin: 'https://evil.example' })).status, 403);
  assert.equal(client.calls, 0);
  assert.equal((await get('/api/snapshot', undefined, { 'Sec-Fetch-Site': 'same-origin', Origin: `http://localhost:${port}` })).status, 200);
  assert.equal((await get('/', undefined, { 'Sec-Fetch-Site': 'none' })).status, 200);
});

test('cross-site navigation to the page itself is allowed', async () => {
  assert.equal((await get('/', undefined, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' })).status, 200);
  assert.equal((await get('/app.js', undefined, { 'Sec-Fetch-Site': 'same-origin' })).status, 404);
});
