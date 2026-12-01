import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function send(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

const sendJson = (res, status, value) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
const notFound = (res) => send(res, 404, 'text/plain; charset=utf-8', 'Not found');

/**
 * @param {string} publicDir
 * @param {string} pathname
 * @returns {string|null} Absolute file path inside publicDir, or null when not servable.
 */
function resolveStatic(publicDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  } catch {
    return null;
  }
  if (decoded.split('/').includes('..') || !CONTENT_TYPES[extname(decoded)]) {
    return null;
  }
  const root = normalize(publicDir + sep);
  const file = normalize(join(root, decoded));
  return file.startsWith(root) ? file : null;
}

/**
 * @param {{client: {fetchSnapshot(org: string): Promise<{snapshot: object, stats: {cost: number, remaining: number|null, ms: number}}>}, org: string, publicDir: string, log?: (line: string) => void}} options
 * @returns {http.Server}
 */
export function createServer({ client, org, publicDir, log = console.log }) {
  let inflight = null;

  const refresh = () => {
    inflight ??= client.fetchSnapshot(org)
      .then(({ snapshot, stats }) => {
        log(`[review-queue] ${snapshot.prs.length} PRs in ${(stats.ms / 1000).toFixed(1)} s, ${stats.cost} points, ${stats.remaining} left`);
        return snapshot;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  const server = http.createServer(async (req, res) => {
    const port = server.address().port;
    if (req.headers.host !== `localhost:${port}` && req.headers.host !== `127.0.0.1:${port}`) {
      send(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    if (req.method !== 'GET') {
      notFound(res);
      return;
    }
    const { pathname } = new URL(req.url, `http://localhost:${port}`);
    const ownOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
    const fetchSite = req.headers['sec-fetch-site'];
    const foreignSite = fetchSite === 'cross-site' || fetchSite === 'same-site';
    const foreignOrigin = req.headers.origin !== undefined && !ownOrigins.includes(req.headers.origin);
    if (pathname.startsWith('/api/') && (foreignSite || foreignOrigin)) {
      send(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }

    if (pathname === '/api/config') {
      sendJson(res, 200, { org });
      return;
    }
    if (pathname === '/api/snapshot') {
      try {
        sendJson(res, 200, await refresh());
      } catch (err) {
        sendJson(res, 502, { error: { kind: err?.kind ?? 'unknown', message: err?.message ?? String(err) } });
      }
      return;
    }

    const file = resolveStatic(publicDir, pathname);
    if (!file) {
      notFound(res);
      return;
    }
    try {
      send(res, 200, CONTENT_TYPES[extname(file)], await readFile(file));
    } catch {
      notFound(res);
    }
  });

  return server;
}
