import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCliArgs, main, UsageError, USAGE } from '../src/cli.js';

test('parseCliArgs defaults', () =>
  assert.deepEqual(parseCliArgs(['--org', 'acme']), { org: 'acme', port: 7357, open: true, help: false, terminal: null }));

test('parseCliArgs port and --no-open', () =>
  assert.deepEqual(parseCliArgs(['--org', 'acme', '--port', '8000', '--no-open']), { org: 'acme', port: 8000, open: false, help: false, terminal: null }));

const TERMINAL_DEFAULTS = {
  watch: false, intervalMin: 5, json: false, mine: false, reviewer: null, noReviewer: false,
  author: null, repo: null, sort: 'oldest', flat: false,
};

test('parseCliArgs --print defaults', () =>
  assert.deepEqual(parseCliArgs(['--org', 'acme', '--print']).terminal, TERMINAL_DEFAULTS));

test('parseCliArgs terminal filters, sort and flat', () =>
  assert.deepEqual(
    parseCliArgs(['--org', 'acme', '--print', '--reviewer', '@ana', '--author', '@bob', '--repo', 'api', '--sort', 'newest', '--flat']).terminal,
    { ...TERMINAL_DEFAULTS, reviewer: 'ana', author: 'bob', repo: 'api', sort: 'newest', flat: true },
  ));

test('parseCliArgs --watch with --interval, --json and team reviewer', () => {
  assert.deepEqual(parseCliArgs(['--org', 'acme', '--watch', '--interval', '2', '--mine']).terminal,
    { ...TERMINAL_DEFAULTS, watch: true, intervalMin: 2, mine: true });
  assert.deepEqual(parseCliArgs(['--org', 'acme', '--json', '--reviewer', 'team:core']).terminal,
    { ...TERMINAL_DEFAULTS, json: true, reviewer: 'team:core' });
  assert.equal(parseCliArgs(['--org', 'acme', '--print', '--no-reviewer']).terminal.noReviewer, true);
});

test('parseCliArgs rejects terminal flags in browser mode and browser flags in terminal mode', () => {
  assert.throws(() => parseCliArgs(['--org', 'acme', '--mine']), /--mine only works with --print, --watch or --json/);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--sort', 'newest']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--print', '--port', '8000']), /--port only works in browser mode/);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--json', '--no-open']), UsageError);
});

test('parseCliArgs rejects conflicting or invalid terminal options', () => {
  assert.throws(() => parseCliArgs(['--org', 'acme', '--print', '--json']), /Choose one of --print, --watch or --json/);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--watch', '--json']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--print', '--interval', '2']), /--interval only works with --watch/);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--watch', '--interval', '0']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--watch', '--interval', '31']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--watch', '--interval', '1.5']), UsageError);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--print', '--mine', '--reviewer', 'ana']), /Choose one of --mine/);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--print', '--sort', 'size']), /--sort must be one of/);
  assert.throws(() => parseCliArgs(['--org', 'acme', '--print', '--reviewer', '@']), /--reviewer needs a value/);
});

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
    runTerminal: async () => { throw new Error('runTerminal should not be called'); },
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
  assert.equal(ok.out[0], USAGE);
  assert.match(USAGE, /^Usage: gh review-queue --org <org> \[--port <n>\] \[--no-open\]\n/);
  assert.match(USAGE, /--print \| --watch \[--interval <min>\] \| --json/);
  const bad = harness();
  assert.equal(await main([], bad.deps), 1);
  assert.equal(bad.err.at(-1), USAGE);
});

test('main in terminal mode runs the terminal output instead of the server', async () => {
  const calls = [];
  const h = harness({
    listen: async () => { throw new Error('listen should not be called'); },
    runTerminal: async (options) => { calls.push(options); return 0; },
  });
  assert.equal(await main(['--org', 'acme', '--print', '--mine'], h.deps), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].org, 'acme');
  assert.equal(calls[0].mine, true);
  assert.deepEqual(h.out, []);
  assert.deepEqual(h.opened, []);
});

test('main returns the terminal output exit code and checks the org first', async () => {
  const failing = harness({ runTerminal: async () => 1 });
  assert.equal(await main(['--org', 'acme', '--json'], failing.deps), 1);
  const unknown = harness({ client: { validateOrg: async () => { throw { kind: 'not_found', message: 'HTTP 404' }; } } });
  assert.equal(await main(['--org', 'acme', '--print'], unknown.deps), 1);
  assert.equal(unknown.err[0], 'Organization "acme" not found or not visible to your GitHub account.');
});
