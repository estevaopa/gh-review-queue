import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const TEXT = 'text/plain; charset=utf-8';

function send(res, status, contentType, body) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': contentType });
  res.end(body);
}

const sendJson = (res, status, value) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
const notFound = (res) => send(res, 404, TEXT, 'Not found');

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
 * Streams the hub's events for one refresh as NDJSON and ends after `done` or `error`.
 *
 * @param {http.ServerResponse} res
 * @param {{subscribe(trigger: 'auto'|'manual', listener: (event: object) => void): () => void}} hub
 * @param {'auto'|'manual'} trigger
 */
function streamRefresh(res, hub, trigger) {
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  let open = true;
  let unsubscribe = () => {};
  const close = () => {
    if (open) {
      open = false;
      unsubscribe();
    }
  };
  unsubscribe = hub.subscribe(trigger, (event) => {
    if (!open) {
      return;
    }
    res.write(`${JSON.stringify(event)}\n`);
    if (event.type === 'done' || event.type === 'error') {
      close();
      res.end();
    }
  });
  if (!open) {
    unsubscribe();
    return;
  }
  res.on('close', close);
}

/**
 * @param {{hub: {latest(): object|null, subscribe(trigger: 'auto'|'manual', listener: (event: object) => void): () => void}, org: string, publicDir: string}} options
 * @returns {http.Server}
 */
export function createServer({ hub, org, publicDir }) {
  async function handle(req, res, port) {
    if (req.headers.host !== `localhost:${port}` && req.headers.host !== `127.0.0.1:${port}`) {
      send(res, 403, TEXT, 'Forbidden');
      return;
    }
    if (req.method !== 'GET') {
      notFound(res);
      return;
    }
    let url;
    try {
      url = new URL(req.url, `http://localhost:${port}`);
    } catch {
      send(res, 400, TEXT, 'Bad request');
      return;
    }
    const { pathname } = url;
    const ownOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
    const fetchSite = req.headers['sec-fetch-site'];
    const foreignSite = fetchSite === 'cross-site' || fetchSite === 'same-site';
    const foreignOrigin = req.headers.origin !== undefined && !ownOrigins.includes(req.headers.origin);
    if (pathname.startsWith('/api/') && (foreignSite || foreignOrigin)) {
      send(res, 403, TEXT, 'Forbidden');
      return;
    }

    if (pathname === '/api/config') {
      sendJson(res, 200, { org });
      return;
    }
    if (pathname === '/api/snapshot') {
      const latest = hub.latest();
      if (latest) {
        sendJson(res, 200, latest);
      } else {
        res.writeHead(204, BASE_HEADERS);
        res.end();
      }
      return;
    }
    if (pathname === '/api/refresh') {
      streamRefresh(res, hub, url.searchParams.get('trigger') === 'manual' ? 'manual' : 'auto');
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
  }

  const server = http.createServer((req, res) => {
    handle(req, res, server.address().port).catch(() => {
      if (!res.headersSent) {
        send(res, 500, TEXT, 'Internal error');
      } else {
        res.end();
      }
    });
  });
  return server;
}
