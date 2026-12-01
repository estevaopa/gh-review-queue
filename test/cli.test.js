import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCliArgs, main, UsageError } from '../src/cli.js';

test('parseCliArgs defaults', () =>
  assert.deepEqual(parseCliArgs(['--org', 'acme']), { org: 'acme', port: 7357, open: true, help: false }));

test('parseCliArgs port and --no-open', () =>
  assert.deepEqual(parseCliArgs(['--org', 'acme', '--port', '8000', '--no-open']), { org: 'acme', port: 8000, open: false, help: false }));

test('parseCliArgs requires --org', () => assert.throws(() => parseCliArgs([]), UsageError));

test('parseCliArgs --help needs no org', () => assert.equal(parseCliArgs(['--help']).help, true));

test('parseCliArgs rejects ports outside 1–65535', () => {
  assert.throws(() => parseCliArgs(['--org', 'acme', '--port', '0']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--port', '70000']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--port', 'abc']), UsageError);
});

test('parseCliArgs rejects org names that are not GitHub logins', () => {
  assert.throws(() => parseCliArgs(['--org', 'acme is:closed']), UsageError);
  assert.throws(() => parseCliArgs(['--org', '../user']), UsageError);
});

test('parseCliArgs rejects unknown options', () => assert.throws(() => parseCliArgs(['--org', 'acme', '--bogus']), UsageError));

const harness = (overrides = {}) => {
  const out = [];
  const err = [];
  const opened = [];
  const deps = {
    client: { validateOrg: async () => {} },
    listen: async () => ({}),
    openUrl: (url) => opened.push(url),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...overrides,
  };
  return { deps, out, err, opened };
};

test('main reports an unknown org', async () => {
  const h = harness({ client: { validateOrg: async () => { throw { kind: 'not_found', message: 'HTTP 404' }; } } });
  assert.equal(await main(['--org', 'acme'], h.deps), 1);
  assert.equal(h.err[0], 'Organization "acme" not found or not visible to your GitHub account.');
});

test('main reports missing gh authentication', async () => {
  const h = harness({ client: { validateOrg: async () => { throw { kind: 'auth', message: 'HTTP 401' }; } } });
  assert.equal(await main(['--org', 'acme'], h.deps), 1);
  assert.equal(h.err[0], 'GitHub CLI is not authenticated. Run "gh auth login" first.');
});

test('main reports a busy port', async () => {
  const h = harness({ listen: async () => { throw Object.assign(new Error('busy'), { code: 'EADDRINUSE' }); } });
  assert.equal(await main(['--org', 'acme'], h.deps), 1);
  assert.equal(h.err[0], 'Port 7357 is in use. Choose another with --port.');
});

test('main starts, prints the URL and opens the browser', async () => {
  const h = harness();
  assert.equal(await main(['--org', 'acme'], h.deps), 0);
  assert.equal(h.out[0], 'Review queue for acme at http://localhost:7357 (Ctrl+C to stop)');
  assert.deepEqual(h.opened, ['http://localhost:7357']);
});

test('main with --no-open does not open the browser', async () => {
  const h = harness();
  assert.equal(await main(['--org', 'acme', '--no-open'], h.deps), 0);
  assert.deepEqual(h.opened, []);
});

test('main prints usage for --help and for bad arguments', async () => {
  const ok = harness();
  assert.equal(await main(['--help'], ok.deps), 0);
  assert.equal(ok.out[0], 'Usage: gh review-queue --org <org> [--port <n>] [--no-open]');
  const bad = harness();
  assert.equal(await main([], bad.deps), 1);
  assert.equal(bad.err.at(-1), 'Usage: gh review-queue --org <org> [--port <n>] [--no-open]');
});
