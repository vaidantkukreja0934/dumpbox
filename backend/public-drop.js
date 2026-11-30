'use strict';

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIST = path.join(PROJECT_ROOT, 'frontend', 'dist');
const PUBLIC_ROOM_TIMEOUT_MS = 5 * 60 * 1000;
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'
]);
// A public gateway must never relay navigation or session-control headers from
// an upstream. Only response metadata needed by the room SPA is forwarded.
const SAFE_RESPONSE_HEADERS = new Set([
  'content-type', 'content-length', 'content-disposition', 'content-range',
  'accept-ranges', 'cache-control', 'etag', 'last-modified', 'vary',
  'x-content-type-options', 'content-security-policy', 'referrer-policy',
  'x-frame-options', 'permissions-policy'
]);

// The public gateway may only proxy to its configured backend. Build the
// upstream target from an origin-form request target and validate the resolved
// origin; absolute-form and protocol-relative targets could otherwise select an
// attacker-controlled origin (open proxy / SSRF).
function resolveUpstreamTarget(rawTarget, backend) {
  if (typeof rawTarget !== 'string' || !rawTarget.startsWith('/') || rawTarget.startsWith('//') ||
      /[\u0000-\u001f\u007f\\]/.test(rawTarget)) {
    throw new TypeError('Invalid Drop Room request target');
  }
  const target = new URL(rawTarget, backend);
  if (target.origin !== backend.origin) throw new TypeError('Unexpected Drop Room upstream origin');
  return target;
}

function createPublicDropApp({
  backendUrl = process.env.DUMPBOX_PUBLIC_DROP_UPSTREAM || 'http://127.0.0.1:3070',
  distRoot = DEFAULT_DIST
} = {}) {
  const backend = new URL(backendUrl);
  if (!['http:', 'https:'].includes(backend.protocol)) throw new TypeError('Public Drop upstream must use HTTP or HTTPS');
  if (!backend.hostname || backend.username || backend.password || backend.pathname !== '/' || backend.search || backend.hash) {
    throw new TypeError('Public Drop upstream must be an origin URL without credentials, query, or fragment');
  }
  const indexFile = path.join(distRoot, 'index.html');
  const assetsRoot = path.join(distRoot, 'assets');
  if (!fs.existsSync(indexFile) || !fs.statSync(indexFile).isFile()) {
    throw new Error(`Frontend build not found: ${indexFile}`);
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    });
    next();
  });

  function proxyRoom(req, res) {
    let upstreamUrl;
    try {
      upstreamUrl = resolveUpstreamTarget(req.originalUrl || req.url || '/', backend);
    } catch {
      return res.status(400).json({ error: 'Invalid Drop Room request' });
    }
    const headers = { ...req.headers, host: backend.host };
    for (const name of Object.keys(headers)) {
      const lower = name.toLowerCase();
      // The upstream is the local backend, not the public client. Never let a
      // caller-supplied forwarding chain or credentials influence its trust
      // decisions or leak to an origin other than the configured backend.
      if (HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith('x-forwarded-') ||
          lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') delete headers[name];
    }
    const transport = backend.protocol === 'https:' ? require('node:https') : http;
    const upstream = transport.request(upstreamUrl, {
      method: req.method,
      headers,
      timeout: PUBLIC_ROOM_TIMEOUT_MS
    }, response => {
      res.status(response.statusCode || 502);
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined && SAFE_RESPONSE_HEADERS.has(name.toLowerCase())) res.setHeader(name, value);
      }
      response.on('error', error => {
        if (res.headersSent) res.destroy(error);
        else res.status(502).end();
      });
      response.pipe(res);
    });

    upstream.on('timeout', () => upstream.destroy(Object.assign(new Error('Public Drop upstream timed out'), { code: 'ETIMEDOUT' })));
    upstream.on('error', error => {
      if (req.aborted || res.destroyed) return;
      console.error('[DumpBox Public Drop] Upstream request failed:', error.message);
      if (!res.headersSent) res.status(502).json({ error: 'Drop Room backend unavailable' });
      else res.destroy(error);
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
  }

  // The production SPA uses the /dumpbox base even when opened at /r/:code.
  // Only its compiled public assets and icon are exposed; admin.html and the
  // normal dashboard entrypoint are never served by this gateway.
  app.use('/dumpbox/assets', express.static(assetsRoot, { index: false, dotfiles: 'deny', fallthrough: true }));
  app.get('/dumpbox/dumpbox-icon.svg', (_req, res) => res.sendFile(path.join(distRoot, 'dumpbox-icon.svg')));

  const publicRoutes = [
    ['/api/rooms/:code', 'get'],
    ['/api/rooms/:code/upload', 'post'],
    ['/api/rooms/:code/files/:id/download', 'get'],
    ['/api/rooms/:code/files/:id/preview', 'get']
  ];
  for (const [route, method] of publicRoutes) {
    app[method](route, proxyRoom);
    app[method](`/dumpbox${route}`, proxyRoom);
  }

  app.use(['/api', '/dumpbox/api'], (_req, res) => {
    res.status(403).json({ error: 'This public endpoint only supports Drop Rooms.' });
  });

  // The anonymous room page itself is served from the same compiled SPA.
  app.get(/^\/r\/[^/]+(?:\/.*)?$/, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(indexFile);
  });
  app.use((_req, res) => res.status(404).send('Not found'));
  return app;
}

if (require.main === module) {
  const { port, host } = require('./core/runtime-config').resolveListenConfig(process.env, {
    portKey: 'DUMPBOX_PUBLIC_DROP_PORT', hostKey: 'DUMPBOX_PUBLIC_DROP_HOST',
    defaultPort: 3071, defaultHost: '127.0.0.1'
  });
  const app = createPublicDropApp();
  const displayHost = host.includes(':') ? `[${host}]` : host;
  app.listen(port, host, () => console.log(`[DumpBox Public Drop] Gateway listening on http://${displayHost}:${port}`));
}

module.exports = { createPublicDropApp, resolveUpstreamTarget };
