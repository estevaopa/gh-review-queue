import * as util from 'node:util';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 7357;
export const DEFAULT_INTERVAL_MIN = 5;
export const SORTS = ['oldest', 'newest', 'repo'];
export const USAGE = [
  'Usage: gh review-queue --org <org> [--port <n>] [--no-open]',
  '       gh review-queue --org <org> (--print | --watch [--interval <min>] | --json)',
  '                       [--mine | --reviewer <login|team:slug> | --no-reviewer]',
  '                       [--author <login>] [--repo <name>] [--sort oldest|newest|repo] [--flat]',
].join('\n');
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const BROWSER_ONLY = ['port', 'no-open'];
const TERMINAL_ONLY = ['mine', 'reviewer', 'no-reviewer', 'author', 'repo', 'sort', 'flat', 'interval'];

export class UsageError extends Error {}

/** @typedef {import('./tty.js').TerminalOptions} TerminalOptions */

const withoutAt = (value) => (value === undefined ? null : value.replace(/^@/, ''));

/**
 * @param {string[]} argv
 * @returns {{org: string, port: number, open: boolean, help: boolean, terminal: Omit<TerminalOptions, 'org'>|null}}
 */
export function parseCliArgs(argv) {
  let values;
  try {
    ({ values } = util.parseArgs({
      args: argv,
      options: {
        org: { type: 'string' },
        port: { type: 'string' },
        'no-open': { type: 'boolean' },
        print: { type: 'boolean' },
        watch: { type: 'boolean' },
        json: { type: 'boolean' },
        interval: { type: 'string' },
        mine: { type: 'boolean' },
        reviewer: { type: 'string' },
        'no-reviewer': { type: 'boolean' },
        author: { type: 'string' },
        repo: { type: 'string' },
        sort: { type: 'string' },
        flat: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
    }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  const help = values.help === true;
  if (help) {
    return { org: values.org ?? '', port: DEFAULT_PORT, open: false, help, terminal: null };
  }
  if (!values.org || !GITHUB_LOGIN.test(values.org)) {
    throw new UsageError('A valid --org is required.');
  }

  const modes = ['print', 'watch', 'json'].filter((mode) => values[mode] === true);
  if (modes.length > 1) {
    throw new UsageError(`Choose one of --print, --watch or --json (got --${modes.join(' and --')}).`);
  }
  const given = (names) => names.filter((name) => values[name] !== undefined);
  if (modes.length === 0) {
    const misplaced = given(TERMINAL_ONLY);
    if (misplaced.length > 0) {
      throw new UsageError(`--${misplaced[0]} only works with --print, --watch or --json.`);
    }
    const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new UsageError('--port must be an integer between 1 and 65535.');
    }
    return { org: values.org, port, open: values['no-open'] !== true, help, terminal: null };
  }

  const misplaced = given(BROWSER_ONLY);
  if (misplaced.length > 0) {
    throw new UsageError(`--${misplaced[0]} only works in browser mode (without --print, --watch or --json).`);
  }
  if (values.interval !== undefined && values.watch !== true) {
    throw new UsageError('--interval only works with --watch.');
  }
  const intervalMin = values.interval === undefined ? DEFAULT_INTERVAL_MIN : Number(values.interval);
  if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 30) {
    throw new UsageError('--interval must be a whole number of minutes between 1 and 30.');
  }
  if (given(['mine', 'reviewer', 'no-reviewer']).length > 1) {
    throw new UsageError('Choose one of --mine, --reviewer or --no-reviewer.');
  }
  for (const name of ['reviewer', 'author', 'repo']) {
    if (values[name] !== undefined && withoutAt(values[name]).trim() === '') {
      throw new UsageError(`--${name} needs a value.`);
    }
  }
  const sort = values.sort ?? SORTS[0];
  if (!SORTS.includes(sort)) {
    throw new UsageError(`--sort must be one of ${SORTS.join(', ')}.`);
  }
  return {
    org: values.org,
    port: DEFAULT_PORT,
    open: false,
    help,
    terminal: {
      watch: values.watch === true,
      intervalMin,
      json: values.json === true,
      mine: values.mine === true,
      reviewer: withoutAt(values.reviewer),
      noReviewer: values['no-reviewer'] === true,
      author: withoutAt(values.author),
      repo: values.repo ?? null,
      sort,
      flat: values.flat === true,
    },
  };
}

/**
 * @param {string} url
 */
export function openUrl(url) {
  const [command, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The URL is already printed; opening the browser is a convenience.
  }
}

/**
 * @param {string[]} argv
 * @param {{client: {validateOrg(org: string): Promise<void>}, listen: (port: number, org: string) => Promise<unknown>, openUrl: (url: string) => void, runTerminal: (options: TerminalOptions) => Promise<number>, out: (line: string) => void, err: (line: string) => void}} deps
 * @returns {Promise<number>} Process exit code.
 */
export async function main(argv, { client, listen, openUrl: open, runTerminal, out, err }) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) {
      throw error;
    }
    err(error.message);
    err(USAGE);
    return 1;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }

  try {
    await client.validateOrg(args.org);
  } catch (error) {
    if (error?.kind === 'not_found') {
      err(`Organization "${args.org}" not found or not visible to your GitHub account.`);
    } else if (error?.kind === 'auth') {
      err('GitHub CLI is not authenticated. Run "gh auth login" first.');
    } else {
      err(`GitHub CLI failed: ${error?.message ?? error}`);
    }
    return 1;
  }

  if (args.terminal) {
    return runTerminal({ org: args.org, ...args.terminal });
  }

  try {
    await listen(args.port, args.org);
  } catch (error) {
    err(error?.code === 'EADDRINUSE' ? `Port ${args.port} is in use. Choose another with --port.` : String(error?.message ?? error));
    return 1;
  }

  const url = `http://localhost:${args.port}`;
  out(`Review queue for ${args.org} at ${url} (Ctrl+C to stop)`);
  if (args.open) {
    open(url);
  }
  return 0;
}

async function run() {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 18) {
    console.error(`gh-review-queue needs Node 18 or newer (found ${process.versions.node}).`);
    process.exit(1);
  }
  const { createGithubClient } = await import('./github.js');
  const { createServer } = await import('./server.js');
  const { createRefreshHub } = await import('./hub.js');
  const { runRefresh } = await import('./refresh.js');
  const { runTerminal, CLEAR_SCREEN } = await import('./tty.js');
  const client = createGithubClient();
  const { stdout, stderr, env } = process;
  const color = stdout.isTTY === true && env.NO_COLOR === undefined && env.TERM !== 'dumb';
  const terminal = (options) => runTerminal({
    client,
    options,
    runRefresh,
    out: (text) => stdout.write(text),
    err: (line) => console.error(line),
    progress: stderr.isTTY ? (message) => stderr.write(`\r\x1b[K${message ?? ''}`) : () => {},
    color,
    width: () => (stdout.isTTY ? stdout.columns || 80 : Infinity),
    bell: stdout.isTTY ? () => stdout.write('\x07') : () => {},
    clear: stdout.isTTY ? () => stdout.write(CLEAR_SCREEN) : () => {},
  });
  const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
  const listen = (port, org) => new Promise((resolve, reject) => {
    const hub = createRefreshHub({ client, org, runRefresh });
    const server = createServer({ hub, org, publicDir });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
  const code = await main(process.argv.slice(2), {
    client,
    listen,
    openUrl,
    runTerminal: terminal,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  if (code !== 0) {
    process.exit(code);
  }
  process.on('SIGINT', () => process.exit(0));
}

const isEntry = () => {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};

if (process.argv[1] && isEntry()) {
  run();
}
