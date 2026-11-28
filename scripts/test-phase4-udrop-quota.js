#!/usr/bin/env node
/* U-1: chunked Universal Drop uploads must be quota/space checked before staging. */
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'phase4-udrop-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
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

const service = createUniversalDropService({ db, activeRoot: ACTIVE, secret: process.env.DUMPBOX_SESSION_SECRET });
let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const stagedNames = () => fs.readdirSync(ACTIVE).filter(name => name.startsWith('.dumpbox-upload-pending-'));
const reservations = () => db.prepare('SELECT COUNT(*) c FROM quota_reservations WHERE expires_at>?').get(Date.now()).c;

function seedUser(quotaBytes) {
  const info = db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES(?,?,?,?,?,?)`).run('phase4-udrop-' + crypto.randomBytes(4).toString('hex'), 'x', 'USER', 1, quotaBytes, new Date().toISOString());
  return Number(info.lastInsertRowid);
}

function chunkedUpload(base, token, parts) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/u/${token}/files`, {
      method: 'POST',
      headers: {
        Origin: base,
        'Transfer-Encoding': 'chunked',
        'Content-Type': 'multipart/form-data; boundary=----phase4'
      }
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    const boundary = '----phase4';
    for (const [name, content] of parts) {
      req.write(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`);
      req.write(content);
      req.write('\r\n');
    }
    req.end(`--${boundary}--\r\n`);
  });
}

(async () => {
  const userId = seedUser(4096);
  const session = service.createSession({ userId, label: 'phase4 quota', expiresInHours: 1, maxFileBytes: 4096, maxTotalBytes: 4096 });
  const token = session.token;
  const limiter = { consume: () => ({ allowed: true, remaining: 100 }) };
  let hooks = {};
  const { app } = createReceiverApp({
    db, activeRoot: ACTIVE, secret: process.env.DUMPBOX_SESSION_SECRET,
    settingsProvider: { get: () => ({ universalDropEnabled: true }) },
    limiter, logger: { log() {}, error: (...args) => console.error('[receiver]', ...args) },
    hooks: { afterReservation: (...args) => hooks.afterReservation?.(...args), beforeRecord: (...args) => hooks.beforeRecord?.(...args) }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Chunked request well above both session and owner quota: rejected before staging.
  let before = stagedNames().length;
  let result = await chunkedUpload(base, token, [['huge.txt', 'x'.repeat(9000)]]);
  assert.equal(result.status, 413, result.body);
  assert.equal(stagedNames().length, before, 'rejected chunked upload must not stage files');
  assert.equal(reservations(), 0, 'rejected chunked upload must release its reservation');
  pass('chunked upload above quota is rejected before staging');

  // A chunked upload within limits succeeds and quarantines its files.
  result = await chunkedUpload(base, token, [['ok.txt', 'ok bytes']]);
  assert.equal(result.status, 201, result.body);
  assert.equal(reservations(), 0, 'consumed reservation must be cleared on commit');
  const pendingBytes = Number(db.prepare(`SELECT COALESCE(SUM(size),0) bytes FROM universal_drop_files WHERE user_id=? AND status='pending'`).get(userId).bytes);
  assert.equal(pendingBytes, 8);
  for (const name of stagedNames()) fs.unlinkSync(path.join(ACTIVE, name));
  db.prepare("UPDATE universal_drop_files SET status='rejected', decided_at=?").run(new Date().toISOString());
  pass('staged bytes are accounted for and reservations are consumed atomically');

  // Concurrent full-headroom reservations: only one may claim the same headroom.
  const userId2 = seedUser(2000);
  const session2 = service.createSession({ userId: userId2, label: 'phase4 race', expiresInHours: 1, maxFileBytes: 2000, maxTotalBytes: 2000 });
  const token2 = session2.token;
  const [a, b] = await Promise.all([
    chunkedUpload(base, token2, [['race-a.txt', 'a'.repeat(1200)]]),
    chunkedUpload(base, token2, [['race-b.txt', 'b'.repeat(1200)]])
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 413], JSON.stringify([a.body, b.body]));
  assert.equal(reservations(), 0, 'race losers must not leak reservations');
  pass('concurrent chunked requests cannot both spend the same quota headroom');
  for (const name of stagedNames()) fs.unlinkSync(path.join(ACTIVE, name));
  db.prepare("UPDATE universal_drop_files SET status='rejected', decided_at=? WHERE status='pending'").run(new Date().toISOString());

  // Deterministic interleaving: observe the durable reservation mid-flight.
  const userIdHook = seedUser(4096);
  const sessionHook = service.createSession({ userId: userIdHook, label: 'phase4 hook', expiresInHours: 1, maxFileBytes: 4096, maxTotalBytes: 4096 });
  let midflight = null;
  hooks.afterReservation = reservation => {
    const peek = new Database(path.join(DATA, 'dumpbox.db'), { readonly: true });
    midflight = peek.prepare('SELECT bytes,operation FROM quota_reservations WHERE id=?').get(reservation.id);
    peek.close();
  };
  const hooked = await chunkedUpload(base, sessionHook.token, [['hooked.txt', 'observed']]);
  hooks.afterReservation = null;
  assert.equal(hooked.status, 201, hooked.body);
  assert.match(midflight?.operation || '', /^universal_drop_upload:\d+$/, 'reservation must be durable and session-scoped when staging starts');
  assert.ok(midflight.bytes >= 8, 'mid-flight reservation must cover the declared request bytes');
  for (const name of stagedNames()) fs.unlinkSync(path.join(ACTIVE, name));
  db.prepare("UPDATE universal_drop_files SET status='rejected', decided_at=? WHERE status='pending'").run(new Date().toISOString());
  pass('afterReservation hook observes a durable mid-flight reservation');

  // Deterministic U-2 interleaving: staged file vanishes before recordUploads.
  const userIdVanish = seedUser(4096);
  const sessionVanish = service.createSession({ userId: userIdVanish, label: 'phase4 vanish', expiresInHours: 1, maxFileBytes: 4096, maxTotalBytes: 4096 });
  hooks.beforeRecord = (request, files) => {
    for (const file of files) fs.unlinkSync(file.path);
  };
  const vanished = await chunkedUpload(base, sessionVanish.token, [['vanished.txt', 'gone']]);
  hooks.beforeRecord = null;
  assert.equal(vanished.status, 410, vanished.body);
  assert.match(vanished.body, /TRANSFER_EXPIRED/, vanished.body);
  assert.equal(reservations(), 0, 'disappeared staged file must release its reservation');
  assert.equal(stagedNames().length, 0, 'disappeared staged file must not be retried forever');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM universal_drop_files WHERE user_id=?").get(userIdVanish).c, 0);
  pass('staged file disappearing before recordUploads fails closed with no leaked reservation');

  // Reservation released when the client aborts mid-upload.
  const userId3 = seedUser(4096);
  const session3 = service.createSession({ userId: userId3, label: 'phase4 abort', expiresInHours: 1, maxFileBytes: 4096, maxTotalBytes: 4096 });
  const aborted = await new Promise(resolve => {
    const req = http.request(`${base}/u/${session3.token}/files`, {
      method: 'POST', headers: { Origin: base, 'Transfer-Encoding': 'chunked', 'Content-Type': 'multipart/form-data; boundary=----phase4' }
    }, res => { let body = ''; res.on('data', c => body += c); res.on('end', () => resolve({ status: res.statusCode, body })); });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.write('------phase4\r\nContent-Disposition: form-data; name="files"; filename="abort.txt"\r\n\r\npartial');
    setTimeout(() => req.destroy(), 30);
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(reservations(), 0, 'aborted upload must release its reservation');
  assert.equal(stagedNames().length, 0, 'aborted upload must not leave staged files');
  assert.ok(aborted.status !== 201);
  pass('interrupted chunked uploads release reservations and staged data');

  // Missing staged file is a controlled 410 and leaves no quarantine row.
  const beforeRows = db.prepare('SELECT COUNT(*) c FROM universal_drop_files').get().c;
  assert.throws(() => service.recordUploads({
    token,
    files: [{ filename: '.dumpbox-upload-pending-' + Date.now() + '-' + crypto.randomBytes(16).toString('hex'), originalname: 'gone.txt', size: 3 }]
  }), error => error.status === 410 && error.code === 'TRANSFER_EXPIRED');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM universal_drop_files').get().c, beforeRows);
  pass('missing staged upload produces a controlled TRANSFER_EXPIRED error');

  // Commit-time authoritative check still rejects a valid staged file once the session is revoked.
  const userId4 = seedUser(4096);
  const s4 = service.createSession({ userId: userId4, label: 'phase4 commit', expiresInHours: 1, maxFileBytes: 4096, maxTotalBytes: 4096 });
  const staged = '.dumpbox-upload-pending-' + Date.now() + '-' + crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(ACTIVE, staged), 'final');
  service.revokeSession({ userId: userId4, sessionId: s4.session.id });
  assert.throws(() => service.recordUploads({ token: s4.token, files: [{ filename: staged, originalname: 'final.txt', size: 4 }] }),
    error => error.status === 410);
  fs.unlinkSync(path.join(ACTIVE, staged));
  pass('commit-time session check remains authoritative');

  server.close();
  db.close();
  try { require('node:child_process').execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} Phase 4 Universal Drop quota checks passed.`);
  process.exit(0);
})().catch(error => { console.error('FAIL ' + (error.stack || error.message)); process.exit(1); });
