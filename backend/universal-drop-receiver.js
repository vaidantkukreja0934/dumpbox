'use strict';

/**
 * Isolated Universal Drop receiver.
 *
 * This is the ONLY process a public tunnel may point at. It speaks to the
 * DumpBox database and quarantine directory directly and exposes exactly three
 * public things: a sender page, a session info/health read, and a file upload.
 * It never proxies to the main application, never reads the owner's library and
 * has no login, admin, share, WebDAV or filesystem browsing routes.
 *
 * Run it separately from the application server:
 *   node backend/universal-drop-receiver.js
 */

const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { createUniversalDropService } = require('./core/universal-drop-service');
const { renderSenderPage } = require('./core/universal-drop-page');
const { createRequestLimiter } = require('./core/request-limiter');
const { createReceiverClientResolver } = require('./core/receiver-client-address');
const { resolveListenConfig } = require('./core/runtime-config');
const settings = require('./core/server-settings');

const STAGED_NAME = () => `.dumpbox-upload-pending-${Date.now()}-${crypto.randomBytes(16).toString('hex')}`;
const MAX_FILES = 20;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
};

function createReceiverApp({ db, activeRoot, secret, settingsProvider = settings, limiter, audit = null, now, logger = console, env = process.env, clientResolver = null, healthLimiter = null, hooks = {} }) {
  if (!limiter) throw new TypeError('Universal Drop receiver needs a request limiter');
  const app = express();
  const resolveClient = clientResolver || createReceiverClientResolver({ env, logger });
  const service = createUniversalDropService({ db, activeRoot, secret, now });

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set(SECURITY_HEADERS);
    res.set('Cache-Control', 'no-store');
    if (process.env.DUMPBOX_COOKIE_SECURE === '1') res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  const enabled = () => {
    try { return !!settingsProvider.get().universalDropEnabled; } catch { return false; }
  };
  const identify = req => resolveClient(req);
  const denyIdentity = (res, html = false) => {
    const body = { error: 'Client identity could not be verified', code: 'CLIENT_IDENTITY_REJECTED' };
    if (html) return res.status(403).type('html').send(renderSenderPage({ token: '', info: null, inactive: true, message: body.error }));
    return res.status(403).json(body);
  };
  const throttle = (key, options) => {
    let result;
    try { result = limiter.consume(key, options); }
    catch (error) {
      logger.error('[DumpBox Universal Drop] Rate limiter unavailable, denying request:', String(error.message || error).slice(0, 160));
      return { allowed: false, retryAfterSeconds: Math.ceil((options?.blockMs || 60000) / 1000), reason: 'limiter_unavailable' };
    }
    if (!result || typeof result.allowed !== 'boolean') {
      logger.error('[DumpBox Universal Drop] Invalid rate limiter result, denying request');
      return { allowed: false, retryAfterSeconds: Math.ceil((options?.blockMs || 60000) / 1000), reason: 'limiter_invalid' };
    }
    return result;
  };
  const healthClock = typeof now === 'function' ? now : () => Date.now();
  const health = healthLimiter || createHealthLimiter({ clock: healthClock });
  const applyHealthLimit = (req, res) => {
    const client = identify(req);
    if (client.rejected) { denyIdentity(res); return false; }
    const decision = health.consume(client.address);
    if (decision.allowed) return true;
    tooMany(res, decision.retryAfterSeconds);
    return false;
  };
  const tooMany = (res, retryAfter) => {
    if (retryAfter) res.set('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many requests from this connection. Try again later.', code: 'TOO_MANY_ATTEMPTS' });
  };
  const inactive = (res, message) => res.status(410).json({ error: message || 'This receiving link is no longer active', code: 'LINK_INACTIVE' });
  const sameOriginUpload = (req, res, next) => {
    const origin = req.get('origin');
    if (req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ error: 'Cross-site uploads are not allowed', code: 'ORIGIN_REJECTED' });
    if (origin) {
      let host;
      try { host = new URL(origin).host; } catch { host = null; }
      if (!host || host !== req.headers.host) return res.status(403).json({ error: 'Origin does not match this receiving service', code: 'ORIGIN_REJECTED' });
    }
    next();
  };

  app.get('/u/health', (req, res) => {
    if (!applyHealthLimit(req, res)) return;
    res.json({ ok: true, service: 'dumpbox-universal-drop', enabled: enabled() });
  });

  app.get('/u/:token', (req, res) => {
    const client = identify(req);
    if (client.rejected) return denyIdentity(res, true);
    const limited = throttle(`ud-page:${client.address}`, { windowMs: 10 * 60 * 1000, maxRequests: 240, blockMs: 5 * 60 * 1000 });
    if (!limited.allowed) {
      res.status(429).type('html').send(renderSenderPage({
        token: req.params.token, info: null, inactive: true,
        message: 'Too many requests from this connection. Wait a few minutes, then open the link again.'
      }));
      return;
    }
    const row = enabled() ? service.resolvePublic(req.params.token) : null;
    const info = row ? service.publicInfo(row) : null;
    res.status(row ? 200 : 404).type('html').send(renderSenderPage({
      token: req.params.token,
      info,
      inactive: !row,
      message: enabled() ? 'This receiving link has expired, was revoked, or has already been used.' : 'Universal Drop receiving is currently turned off.'
    }));
  });

  app.get('/u/:token/info', (req, res) => {
    const client = identify(req);
    if (client.rejected) return denyIdentity(res);
    const limited = throttle(`ud-info:${client.address}`, { windowMs: 10 * 60 * 1000, maxRequests: 240, blockMs: 5 * 60 * 1000 });
    if (!limited.allowed) return tooMany(res, limited.retryAfterSeconds);
    if (!enabled()) return res.status(403).json({ error: 'Universal Drop is disabled', code: 'UNIVERSAL_DROP_DISABLED' });
    const row = service.resolvePublic(req.params.token);
    if (!row) return res.status(404).json({ error: 'This receiving link is no longer active', code: 'LINK_INACTIVE' });
    res.json(service.publicInfo(row));
  });

  app.post('/u/:token/files', sameOriginUpload, (req, res, next) => {
    const client = identify(req);
    if (client.rejected) return denyIdentity(res);
    if (!enabled()) return res.status(403).json({ error: 'Universal Drop is disabled', code: 'UNIVERSAL_DROP_DISABLED' });
    const row = service.resolvePublic(req.params.token);
    if (!row) return inactive(res);
    const sessionLimit = throttle(`ud-session:${row.id}`, { windowMs: 10 * 60 * 1000, maxRequests: 60, blockMs: 10 * 60 * 1000 });
    if (!sessionLimit.allowed) return tooMany(res, sessionLimit.retryAfterSeconds);
    const addressLimit = throttle(`ud-upload:${client.address}`, { windowMs: 10 * 60 * 1000, maxRequests: 120, blockMs: 10 * 60 * 1000 });
    if (!addressLimit.allowed) return tooMany(res, addressLimit.retryAfterSeconds);
    const contentLength = req.get('content-length');
    const declared = contentLength === undefined ? null : Number(contentLength);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
      return res.status(400).json({ error: 'Invalid Content-Length', code: 'INVALID_UPLOAD' });
    }
    let reservation;
    try {
      reservation = service.createUploadReservation(row, { declaredBytes: declared, maxFiles: MAX_FILES });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) logger.error('[DumpBox Universal Drop] Reservation failed:', error.stack || error.message);
      return res.status(status).json({ error: status < 500 ? error.message : 'Could not receive these files',
        ...(error.code ? { code: error.code } : {}) });
    }
    req.universalDropReservation = reservation;
    req.universalDropStaged = [];
    req.universalDropSettled = false;
    const releaseReservation = () => {
      if (req.universalDropSettled) return;
      req.universalDropSettled = true;
      service.releaseUploadReservation(reservation);
    };
    const removeStaged = () => {
      for (const file of req.universalDropStaged) {
        try { fs.unlinkSync(file.path); }
        catch (error) { if (error.code !== 'ENOENT') logger.error('[DumpBox Universal Drop] Staging cleanup failed:', error.message); }
      }
      req.universalDropStaged = [];
    };
    const abortUpload = () => { releaseReservation(); removeStaged(); };
    req.once('aborted', abortUpload);
    res.once('close', () => { if (!req.universalDropSettled) abortUpload(); });

    // Track bytes actually written, so chunked uploads without Content-Length
    // cannot exceed the reservation or the per-file limit before commit.
    const budget = { consumed: 0, bytes: reservation.bytes };
    const countingStorage = {
      _handleFile(request, file, done) {
        const filename = STAGED_NAME();
        const full = path.join(activeRoot, filename);
        let bytes = 0;
        let finished = false;
        const out = fs.createWriteStream(full, { flags: 'wx', mode: 0o600 });
        const tracked = { filename, path: full, size: 0 };
        req.universalDropStaged.push(tracked);
        const failFile = code => {
          if (finished) return;
          finished = true;
          budget.consumed -= bytes;
          const error = Object.assign(new Error('Upload limit reached'), { code });
          const cleanup = () => {
            try { fs.unlinkSync(full); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') logger.error('[DumpBox Universal Drop] Partial staging cleanup failed:', cleanupError.message); }
            done(error);
          };
          out.destroy();
          if (out.closed) cleanup(); else out.once('close', cleanup);
        };
        const counter = new Transform({
          transform(chunk, _encoding, next) {
            const total = bytes + chunk.length;
            if (total > Number(row.max_file_bytes)) return failFile('LIMIT_FILE_SIZE');
            if (budget.consumed + chunk.length > budget.bytes) return failFile('LIMIT_UPLOAD_BUDGET');
            bytes = total;
            budget.consumed += chunk.length;
            next(null, chunk);
          }
        });
        out.on('finish', () => {
          if (finished) return;
          finished = true;
          tracked.size = bytes;
          done(null, { filename, path: full, size: bytes });
        });
        out.on('error', error => { if (!finished) { finished = true; done(error); } });
        counter.on('error', () => failFile('INVALID_UPLOAD'));
        file.stream.pipe(counter).pipe(out);
      },
      _removeFile(request, file, done) {
        fs.unlink(file.path, error => done(error && error.code !== 'ENOENT' ? error : null));
      }
    };
    if (typeof hooks.afterReservation === 'function') {
      try { hooks.afterReservation(reservation, req); }
      catch (error) { releaseReservation(); removeStaged(); throw error; }
    }
    const upload = multer({ storage: countingStorage,
      limits: { fileSize: Number(row.max_file_bytes), files: MAX_FILES, fields: 2, fieldSize: 200, parts: MAX_FILES + 3 }
    }).array('files', MAX_FILES);
    upload(req, res, error => {
      if (!error) return next();
      removeStaged();
      releaseReservation();
      if (error.code === 'LIMIT_FILE_SIZE' || error.code === 'LIMIT_UPLOAD_BUDGET') {
        return res.status(413).json({ error: 'A file is larger than this session allows', code: 'FILE_TOO_LARGE' });
      }
      if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_PART_COUNT') return res.status(413).json({ error: `Send at most ${MAX_FILES} files at a time`, code: 'TOO_MANY_FILES' });
      if (error.code === 'LIMIT_FIELD_VALUE' || error.code === 'LIMIT_FIELD_COUNT') return res.status(400).json({ error: 'Invalid form fields', code: 'INVALID_UPLOAD' });
      logger.error('[DumpBox Universal Drop] Upload rejected:', error.message);
      res.status(400).json({ error: 'The upload could not be read', code: 'INVALID_UPLOAD' });
    });
  }, (req, res) => {
    const uploaded = req.files || [];
    if (!uploaded.length) { service.releaseUploadReservation(req.universalDropReservation); return res.status(400).json({ error: 'Choose at least one file', code: 'NO_FILES' }); }
    let recorded = false;
    try {
      if (typeof hooks.beforeRecord === 'function') hooks.beforeRecord(req, uploaded, req.universalDropReservation);
      const result = service.recordUploads({
        token: req.params.token,
        files: uploaded,
        senderName: req.body?.senderName,
        audit,
        req,
        reservationId: req.universalDropReservation?.id || null
      });
      recorded = true;
      req.universalDropSettled = true;
      res.status(201).json({ ok: true, uploaded: result.count, bytes: result.totalBytes });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) logger.error('[DumpBox Universal Drop] Upload failed:', error.message);
      res.status(status).json({ error: status < 500 ? error.message : 'Could not receive these files', ...(error.code ? { code: error.code } : {}) });
    } finally {
      if (!recorded) {
        service.releaseUploadReservation(req.universalDropReservation);
        for (const file of uploaded) {
          try { fs.unlinkSync(file.path || path.join(activeRoot, path.basename(file.filename))); }
          catch (error) { if (error.code !== 'ENOENT') logger.error('[DumpBox Universal Drop] Upload cleanup failed:', error.message); }
        }
      }
    }
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/u/')) return res.status(404).json({ error: 'Not found' });
    res.status(404).type('text').send('Not found');
  });

  app.use((error, req, res, next) => { // eslint-disable-line no-unused-vars
    logger.error('[DumpBox Universal Drop] Unhandled error:', String(error?.message || error).slice(0, 200));
    if (res.headersSent) return;
    res.status(500).json({ error: 'Could not complete the request' });
  });

  return { app, service };
}

function startReceiver({ env = process.env, logger = console } = {}) {
  const { db } = require('./core/db');
  const { ACTIVE } = require('./core/storage');
  const { getSessionSecret } = require('./core/auth');
  const listen = resolveListenConfig(env, {
    portKey: 'DUMPBOX_UNIVERSAL_DROP_PORT',
    hostKey: 'DUMPBOX_UNIVERSAL_DROP_HOST',
    defaultPort: 3073,
    defaultHost: '127.0.0.1'
  });
  const limiter = createRequestLimiter(db);
  const { createAudit } = require('./core/audit');
  const { app, service } = createReceiverApp({ db, activeRoot: ACTIVE, secret: getSessionSecret(), limiter, audit: createAudit(db), logger });

  const sweep = () => {
    try { service.expireSessions(); service.cleanup(); service.cleanupOrphans(); }
    catch (error) { logger.error('[DumpBox Universal Drop] Cleanup failed:', error.message); }
  };
  sweep();
  const timer = setInterval(sweep, 60 * 60 * 1000);
  timer.unref?.();

  const server = app.listen(listen.port, listen.host, () => {
    logger.log(`[DumpBox Universal Drop] Isolated receiver listening on http://${listen.host}:${listen.port} (only /u/* is public)`);
    logger.log('[DumpBox Universal Drop] Publish it with a tunnel only; do not expose the main application port.');
  });
  server.requestTimeout = 15 * 60 * 1000;
  server.headersTimeout = 30 * 1000;
  server.keepAliveTimeout = 20 * 1000;

  const stop = signal => {
    logger.log(`[DumpBox Universal Drop] ${signal}: stopping receiver`);
    clearInterval(timer);
    server.close(() => { try { db.close(); } catch { /* ignore */ } process.exit(0); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  return { server, app, service };
}

/**
 * Bounded in-memory fixed-window limiter for the public health endpoint.
 * No database or disk work: one Map lookup per probe. The map is capped and
 * evicts oldest entries so a Funnel flood cannot grow memory without limit.
 */
function createHealthLimiter({ clock = () => Date.now(), windowMs = 60 * 1000, maxRequests = 120, blockMs = 60 * 1000, maxEntries = 512 } = {}) {
  const entries = new Map();
  return {
    get size() { return entries.size; },
    consume(address) {
      const key = String(address || 'unknown');
      const at = clock();
      let entry = entries.get(key);
      if (!entry || at - entry.windowStart >= windowMs) {
        entries.delete(key);
        entry = { windowStart: at, count: 0, blockedUntil: 0 };
        entries.set(key, entry);
        if (entries.size > maxEntries) {
          const candidates = [...entries.keys()].filter(k => k !== key);
          const unblocked = candidates.find(k => entries.get(k).blockedUntil < at);
          const victim = unblocked !== undefined ? unblocked : candidates[0];
          if (victim !== undefined) entries.delete(victim);
        }
      }
      if (entry.blockedUntil >= at) return { allowed: false, retryAfterSeconds: Math.ceil((entry.blockedUntil - at) / 1000) };
      entry.count += 1;
      if (entry.count > maxRequests) {
        entry.blockedUntil = at + blockMs;
        return { allowed: false, retryAfterSeconds: Math.ceil(blockMs / 1000) };
      }
      return { allowed: true };
    }
  };
}

module.exports = { createReceiverApp, startReceiver, createHealthLimiter };

if (require.main === module) startReceiver();
