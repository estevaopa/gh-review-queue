import * as util from 'node:util';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 7357;
export const USAGE = 'Usage: gh review-queue --org <org> [--port <n>] [--no-open]';
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export class UsageError extends Error {}

/**
 * @param {string[]} argv
 * @returns {{org: string, port: number, open: boolean, help: boolean}}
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
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
    }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  const help = values.help === true;
  if (help) {
    return { org: values.org ?? '', port: DEFAULT_PORT, open: false, help };
  }
  if (!values.org || !GITHUB_LOGIN.test(values.org)) {
    throw new UsageError('A valid --org is required.');
  }
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UsageError('--port must be an integer between 1 and 65535.');
  }
  return { org: values.org, port, open: values['no-open'] !== true, help };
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
 * @param {{client: {validateOrg(org: string): Promise<void>}, listen: (port: number, org: string) => Promise<unknown>, openUrl: (url: string) => void, out: (line: string) => void, err: (line: string) => void}} deps
 * @returns {Promise<number>} Process exit code.
 */
export async function main(argv, { client, listen, openUrl: open, out, err }) {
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
  const client = createGithubClient();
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
