// Tiny zero-dependency server: serves the PWA from ./public and exposes
// GET /api/feed?url=<feed url>, a fetch proxy that gets around missing CORS
// headers on most feeds. Guarded against SSRF (private/loopback addresses are
// refused, including after redirects and DNS resolution), size-capped,
// time-limited and rate-limited.

import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import zlib from 'node:zlib';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_NETWORKS === '1';
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const RATE_LIMIT = 120; // proxy requests per minute per client IP
const USER_AGENT = 'Mozilla/5.0 (compatible; PWA-RSS-Reader/0.1)';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

// ---------- SSRF protection ----------

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) blocked.addSubnet(addr, prefix, 'ipv6');

function isBlocked(address, family) {
  if (ALLOW_PRIVATE) return false;
  const type = family === 6 || family === 'IPv6' ? 'ipv6' : 'ipv4';
  return blocked.check(address, type);
}

// Used as the socket's DNS lookup, so the address we vet is the address we
// connect to (no DNS-rebinding window).
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    const allowed = addresses.filter((a) => !isBlocked(a.address, a.family));
    if (!allowed.length) {
      return callback(Object.assign(new Error(`Refusing to fetch private address for ${hostname}`), { code: 'EBLOCKED' }));
    }
    if (options && options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

function fetchUpstream(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new HttpError(400, 'Invalid URL')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new HttpError(400, 'Only http and https URLs are allowed'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const literal = net.isIP(host);
    if (literal && isBlocked(host, literal)) return reject(new HttpError(403, 'Refusing to fetch a private address'));

    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'GET',
      lookup: safeLookup,
      timeout: TIMEOUT_MS,
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5',
        'accept-encoding': 'gzip, deflate, br',
      },
    }, (res) => {
      const { statusCode, headers } = res;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new HttpError(502, 'Too many redirects'));
        return resolve(fetchUpstream(new URL(headers.location, u).href, redirects + 1));
      }
      let stream = res;
      const enc = String(headers['content-encoding'] || '').trim().toLowerCase();
      if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());

      const chunks = [];
      let size = 0;
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy();
          reject(new HttpError(502, 'Feed is too large'));
        } else chunks.push(chunk);
      });
      stream.on('end', () => resolve({ status: statusCode, headers, body: Buffer.concat(chunks), finalUrl: u.href }));
      stream.on('error', (e) => reject(new HttpError(502, `Could not decode response: ${e.message}`)));
    });
    req.on('timeout', () => req.destroy(new HttpError(504, 'Upstream timed out')));
    req.on('error', (e) => reject(e instanceof HttpError ? e : new HttpError(e.code === 'EBLOCKED' ? 403 : 502, e.message)));
    req.end();
  });
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- rate limiting ----------

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  let entry = hits.get(ip);
  if (!entry || entry.reset < now) {
    entry = { count: 0, reset: now + 60_000 };
    hits.set(ip, entry);
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of hits) if (entry.reset < now) hits.delete(ip);
}, 60_000).unref();

// ---------- handlers ----------

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function handleFeedProxy(req, res, reqUrl) {
  const target = reqUrl.searchParams.get('url');
  if (!target) return sendJson(res, 400, { error: 'Missing ?url=' });
  if (rateLimited(req.socket.remoteAddress || 'unknown')) return sendJson(res, 429, { error: 'Too many requests, slow down' });
  try {
    const upstream = await fetchUpstream(target);
    if (upstream.status >= 400) {
      return sendJson(res, 502, { error: `Feed server responded with HTTP ${upstream.status}` });
    }
    res.writeHead(200, {
      'content-type': upstream.headers['content-type'] || 'application/octet-stream',
      'cache-control': 'no-store',
      'x-final-url': upstream.finalUrl,
      'access-control-expose-headers': 'x-final-url',
    });
    res.end(upstream.body);
  } catch (e) {
    sendJson(res, e.status || 502, { error: e.message || 'Fetch failed' });
  }
}

async function handleStatic(req, res, reqUrl) {
  let pathname;
  try { pathname = decodeURIComponent(reqUrl.pathname); } catch { pathname = '/'; }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = path.normalize(path.join(ROOT, pathname));
  if (!file.startsWith(ROOT + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      // The service worker handles offline caching; always revalidate here.
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  if (reqUrl.pathname === '/api/feed') return handleFeedProxy(req, res, reqUrl);
  return handleStatic(req, res, reqUrl);
});

server.listen(PORT, HOST, () => {
  console.log(`RSS reader running at http://localhost:${PORT}`);
  if (ALLOW_PRIVATE) console.log('Warning: ALLOW_PRIVATE_NETWORKS=1, the proxy can reach private addresses.');
});
