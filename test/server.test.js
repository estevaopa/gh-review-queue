import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';

const publicDir = mkdtempSync(join(tmpdir(), 'rq-public-'));
mkdirSync(join(publicDir, 'lib'));
writeFileSync(join(publicDir, 'index.html'), '<!doctype html><title>x</title>');
writeFileSync(join(publicDir, 'lib', 'state.js'), 'export {};');
writeFileSync(join(publicDir, 'notes.txt'), 'secret');

const snapshot = { org: 'acme', viewerLogin: 'ana', fetchedAt: '2026-12-01T12:00:00.000Z', failedRepos: [], prs: [] };
const DONE = { type: 'done', snapshot, cached: false };

const hub = {
  snapshot: null,
  script: [],
  triggers: [],
  unsubscribed: 0,
  listener: null,
  latest() {
    return this.snapshot;
  },
  subscribe(trigger, listener) {
    this.triggers.push(trigger);
    this.listener = listener;
    for (const event of this.script) {
      listener(event);
    }
    return () => {
      this.unsubscribed += 1;
    };
  },
};

let server;
let port;

before(async () => {
  server = createServer({ hub, org: 'acme', publicDir });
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
const lines = (body) => body.split('\n').filter(Boolean).map((line) => JSON.parse(line));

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
  assert.deepEqual(JSON.parse((await get('/api/config')).body), { org: 'acme' });
});

test('/api/snapshot is 204 without a snapshot and 200 with one', async () => {
  hub.snapshot = null;
  const empty = await get('/api/snapshot');
  assert.equal(empty.status, 204);
  assert.equal(empty.body, '');
  hub.snapshot = snapshot;
  const full = await get('/api/snapshot');
  assert.equal(full.status, 200);
  assert.deepEqual(JSON.parse(full.body), snapshot);
});

test('/api/refresh streams NDJSON lines and ends after done', async () => {
  hub.triggers = [];
  hub.script = [{ type: 'progress', message: 'Loading repositories…' }, { type: 'repo', repo: 'a', prs: [] }, DONE, { type: 'progress', message: 'late' }];
  const res = await get('/api/refresh');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^application\/x-ndjson/);
  assert.deepEqual(lines(res.body), hub.script.slice(0, 3));
  await get('/api/refresh?trigger=manual');
  await get('/api/refresh?trigger=x');
  assert.deepEqual(hub.triggers, ['auto', 'manual', 'auto']);
});

test('/api/refresh ends after an error event', async () => {
  hub.script = [{ type: 'error', error: { kind: 'rate_limited', message: 'GitHub rate limit reached', resetAt: 1 } }];
  const res = await get('/api/refresh');
  assert.deepEqual(lines(res.body), hub.script);
});

test('closing a stream mid-refresh does not stop the refresh', async () => {
  hub.script = [{ type: 'progress', message: 'Loading repositories…' }];
  hub.unsubscribed = 0;
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/refresh', headers: { Host: `localhost:${port}` } }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', () => {});
    req.on('close', resolve);
    req.end();
    setTimeout(() => reject(new Error('no data')), 2000);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(hub.unsubscribed, 1);
  hub.listener({ type: 'progress', message: 'after close' });
  hub.listener(DONE);
  hub.script = [DONE];
  assert.equal((await get('/api/refresh')).status, 200);
});

test('malformed request target gets 400', async () => {
  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET http://[ HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (part) => { data += part; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400/);
  assert.equal((await get('/api/config')).status, 200);
});

test('requests from other sites are rejected with 403', async () => {
  hub.triggers = [];
  hub.script = [DONE];
  assert.equal((await get('/api/refresh', undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await get('/api/refresh', undefined, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await get('/api/snapshot', undefined, { Origin: 'https://evil.example' })).status, 403);
  assert.deepEqual(hub.triggers, []);
  assert.equal((await get('/api/refresh', undefined, { 'Sec-Fetch-Site': 'same-origin', Origin: `http://localhost:${port}` })).status, 200);
  assert.equal((await get('/', undefined, { 'Sec-Fetch-Site': 'none' })).status, 200);
});

test('cross-site navigation to the page itself is allowed', async () => {
  assert.equal((await get('/', undefined, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' })).status, 200);
});
