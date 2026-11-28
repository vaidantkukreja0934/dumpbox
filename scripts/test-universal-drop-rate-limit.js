#!/usr/bin/env node
'use strict';

/* UDROP-01: fail-closed rate limiting and conservative client identity. */

process.env.DUMPBOX_TEST_FIXTURE = '1';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'udrop-rl-'));
const DATA = path.join(TMP, 'data'), STORAGE = path.join(TMP, 'storage');
fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(STORAGE, { recursive: true });
process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;
process.env.DUMPBOX_SESSION_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.DUMPBOX_UNIVERSAL_DROP_HOST = '127.0.0.1';
process.env.DUMPBOX_UNIVERSAL_DROP_PORT = '0';

require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
const { db } = require('../backend/core/db');
const { ACTIVE } = require('../backend/core/storage');
const { createReceiverApp } = require('../backend/universal-drop-receiver');
const { createUniversalDropService } = require('../backend/core/universal-drop-service');
const { resolveReceiverClient, parseTrustedReceiverProxies } = require('../backend/core/receiver-client-address');

let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const fakeReq = (peer, forwarded) => ({
  socket: { remoteAddress: peer },
  rawHeaders: forwarded === undefined ? [] : ['X-Forwarded-For', forwarded]
});

(async () => {
  const trusted = parseTrustedReceiverProxies('loopback');
  assert.equal(resolveReceiverClient(fakeReq('203.0.113.7')).address, '203.0.113.7');
  assert.equal(resolveReceiverClient(fakeReq('203.0.113.7', '198.51.100.9')).address, '203.0.113.7');
  assert.equal(resolveReceiverClient(fakeReq('127.0.0.1', '198.51.100.9'), trusted).address, '198.51.100.9');
  assert.equal(resolveReceiverClient(fakeReq('203.0.113.7', '198.51.100.9'), trusted).address, '203.0.113.7');
  assert.equal(resolveReceiverClient(fakeReq('127.0.0.1', 'not-an-ip'), trusted).rejected, true);
  assert.equal(resolveReceiverClient(fakeReq('127.0.0.1', '198.51.100.9, 203.0.113.4'), trusted).rejected, true);
  assert.equal(resolveReceiverClient(fakeReq('127.0.0.1', '198.51.100.9, 198.51.100.10'), trusted).rejected, true);
  pass('client identity: direct, spoof, trusted, untrusted, malformed and ambiguous chains');

  // Seed one user and one active session so the upload route reaches its limiter.
  const now = new Date().toISOString();
  const info = db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('udrl','x','ADMIN',1,?,?)`).run(1024 ** 3, now);
  const userId = Number(info.lastInsertRowid);
  const service = createUniversalDropService({ db, activeRoot: ACTIVE, secret: process.env.DUMPBOX_SESSION_SECRET });
  const { token } = service.createSession({ userId, label: 'rate test', expiresInHours: 1, maxFileBytes: 1024 ** 3, maxTotalBytes: 1024 ** 3 });

  let mode = 'allow';
  const keys = [];
  const limiter = { consume(key) { keys.push(key); if (mode === 'throw') throw new Error('limiter database unavailable'); if (mode === 'block') return { allowed: false, retryAfterSeconds: 7 }; return { allowed: true, remaining: 9 }; } };
  const { app } = createReceiverApp({ db, activeRoot: ACTIVE, secret: process.env.DUMPBOX_SESSION_SECRET,
    settingsProvider: { get: () => ({ universalDropEnabled: true }) }, limiter, logger: { log() {}, error() {} } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const get = (url, headers = {}) => fetch(base + url, { headers });
  const post = (url, headers = {}) => fetch(base + url, { method: 'POST', headers: { Origin: base, ...headers } });

  const page = await get(`/u/${token}`);
  assert.equal(page.status, 200);
  const infoRes = await get(`/u/${token}/info`);
  assert.equal(infoRes.status, 200);
  const upload = await post(`/u/${token}/files`, { 'Content-Type': 'multipart/form-data; boundary=----x', 'Content-Length': '0' });
  assert.ok([400, 413].includes(upload.status), `unexpected upload status ${upload.status}`);
  const pageKeys = keys.filter(k => k.startsWith('ud-page:'));
  const infoKeys = keys.filter(k => k.startsWith('ud-info:'));
  const sessionKeys = keys.filter(k => k.startsWith('ud-session:'));
  const uploadKeys = keys.filter(k => k.startsWith('ud-upload:'));
  assert.ok(pageKeys.length && infoKeys.length && sessionKeys.length && uploadKeys.length, JSON.stringify(keys));
  assert.equal(pageKeys[0].split(':')[1], '127.0.0.1');
  pass('page, info, session and upload buckets are independent and keyed by client');

  mode = 'block';
  const blocked = await get(`/u/${token}/info`);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '7');
  const blockedPage = await get(`/u/${token}`);
  assert.equal(blockedPage.status, 429);
  const blockedUpload = await post(`/u/${token}/files`);
  assert.equal(blockedUpload.status, 429);
  pass('budget exhaustion denies page, info and upload requests');

  mode = 'throw';
  const failed = await get(`/u/${token}/info`);
  assert.equal(failed.status, 429, 'limiter failure must fail closed');
  const failedUpload = await post(`/u/${token}/files`);
  assert.equal(failedUpload.status, 429, 'limiter failure must deny uploads');
  pass('limiter backend failure denies access (fail closed)');

  mode = 'allow';
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} Universal Drop rate-limit checks passed.`);
  process.exit(0);
})().catch(error => { console.error('FAIL ' + error.message); process.exit(1); });
