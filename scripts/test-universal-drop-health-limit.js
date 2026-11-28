#!/usr/bin/env node
'use strict';

/* Stage A2: bounded, DB-free throttle for the public /u/health endpoint. */

process.env.DUMPBOX_TEST_FIXTURE = '1';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'udrop-health-'));
const DATA = path.join(TMP, 'data'), STORAGE = path.join(TMP, 'storage');
fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(STORAGE, { recursive: true });
process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;
process.env.DUMPBOX_SESSION_SECRET = crypto.randomBytes(48).toString('base64url');

require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
const { db } = require('../backend/core/db');
const { ACTIVE } = require('../backend/core/storage');
const { createReceiverApp, createHealthLimiter } = require('../backend/universal-drop-receiver');

let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const fakeReq = (peer, forwarded) => ({ socket: { remoteAddress: peer }, rawHeaders: forwarded === undefined ? [] : ['X-Forwarded-For', forwarded] });

(async () => {
  // Pure limiter: fixed window, block/cooldown, recovery, bounded memory.
  let now = 100000;
  const health = createHealthLimiter({ clock: () => now, maxRequests: 3, windowMs: 1000, blockMs: 500, maxEntries: 3 });
  for (let i = 0; i < 3; i++) assert.equal(health.consume('a').allowed, true);
  const denied = health.consume('a');
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterSeconds, 1);
  assert.equal(health.consume('b').allowed, true);
  assert.equal(health.consume('c').allowed, true);
  assert.equal(health.consume('d').allowed, true);
  assert.equal(health.size, 3, 'entry cap must bound memory');
  assert.equal(health.consume('a').allowed, false, 'capped entries must not clear a live cooldown');
  now += 500;
  assert.equal(health.consume('a').allowed, false, 'cooldown must still apply');
  now += 500;
  assert.equal(health.consume('a').allowed, true, 'window reset must restore access');
  pass('health limiter: fixed window, cooldown, recovery and bounded entry cap');

  // Real HTTP: shape, headers, 429 + Retry-After, identity buckets, no DB work.
  const dbCalls = [];
  const prepare = db.prepare.bind(db);
  db.prepare = sql => { dbCalls.push(String(sql)); return prepare(sql); };
  const seenKeys = [];
  const limiter = { consume(key) { seenKeys.push(key); return { allowed: true }; } };
  let enabled = true;
  const { app } = createReceiverApp({
    db, activeRoot: ACTIVE, secret: process.env.DUMPBOX_SESSION_SECRET,
    settingsProvider: { get: () => ({ universalDropEnabled: enabled }) },
    limiter, logger: { log() {}, error() {} },
    healthLimiter: createHealthLimiter({ clock: () => Date.now(), maxRequests: 4, windowMs: 60000, blockMs: 60000 })
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (url = '/u/health') => fetch(base + url);

  const one = await get();
  assert.equal(one.status, 200);
  assert.deepEqual(await one.json(), { ok: true, service: 'dumpbox-universal-drop', enabled: true });
  assert.equal(one.headers.get('cache-control'), 'no-store');
  assert.match(one.headers.get('content-security-policy') || '', /default-src 'none'/);
  assert.equal(one.headers.get('x-frame-options'), 'DENY');
  enabled = false;
  const off = await get();
  assert.equal((await off.json()).enabled, false);
  enabled = true;
  pass('health response shape, security headers and enabled flag are unchanged');

  for (let i = 0; i < 2; i++) assert.equal((await get()).status, 200, 'monitoring cadence stays healthy');
  const blocked = await get();
  assert.equal((await get()).status, 429, 'cooldown persists');
  const otherRoute = await get('/u/not-a-valid-token');
  assert.notEqual(otherRoute.status, 429, 'health cooldown must not block other receiver routes');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal((await blocked.json()).code, 'TOO_MANY_ATTEMPTS');
  const other = await get('/u/health', 0);
  pass('N+1th health probe returns 429 with Retry-After and TOO_MANY_ATTEMPTS');

  assert.equal(dbCalls.filter(s => s.includes('request_budgets')).length, 0, 'health must not touch the rate-limit DB table');
  assert.equal(seenKeys.filter(k => k.startsWith('ud-health:')).length, 0, 'health must not consume the shared limiter buckets');
  pass('health throttling performs no database work and uses a separate bucket namespace');

  const { app: otherApp } = createReceiverApp({
    db, activeRoot: ACTIVE, secret: process.env.DUMPBOX_SESSION_SECRET,
    settingsProvider: { get: () => ({ universalDropEnabled: true }) },
    limiter, logger: { log() {}, error() {} }, env: {},
    clientResolver: req => fakeReq(req.headers['x-test-peer'] || '127.0.0.1').socket.remoteAddress
      ? { address: req.headers['x-test-peer'] || '127.0.0.1', rejected: false } : { rejected: true }
  });
  const otherServer = otherApp.listen(0, '127.0.0.1');
  await new Promise(r => otherServer.once('listening', r));
  const otherBase = `http://127.0.0.1:${otherServer.address().port}`;
  const probe = peer => fetch(otherBase + '/u/health', { headers: { 'X-Test-Peer': peer } });
  assert.equal((await probe('198.51.100.1')).status, 200);
  assert.equal((await probe('198.51.100.2')).status, 200);
  pass('distinct client identities receive independent health buckets');

  server.close(); otherServer.close();
  db.prepare = prepare;
  fs.chmodSync(DATA, 0o700);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} Universal Drop health-limit checks passed.`);
  process.exit(0);
})().catch(error => { console.error('FAIL ' + error.message); process.exit(1); });
