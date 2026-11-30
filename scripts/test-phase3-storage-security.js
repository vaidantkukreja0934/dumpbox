#!/usr/bin/env node
/* Targeted Phase 3 storage/integrity checks (disposable fixtures only). */
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-phase3-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
const children = [];
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log('  ok  ' + name); };
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const pause = ms => new Promise(r => setTimeout(r, ms));
let closureEvidence = null;
function phase23BehavioralEvidence() {
  if (!closureEvidence) {
    closureEvidence = execFileSync(process.execPath, [path.join(ROOT, 'scripts/test-phase23-closure-behavior.js')],
      { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  }
  return closureEvidence;
}
async function call(base, route, { method = 'GET', json, cookie } = {}) {
  const headers = { ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) };
  if (!['GET', 'HEAD'].includes(method)) headers.Origin = base;
  const r = await fetch(base + route, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await r.text();
  let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  return { status: r.status, body, cookie: set.length ? set.map(c => c.split(';')[0]).join('; ') : null };
}

(async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  require(path.join(ROOT, 'backend/core/startup-storage-check')).createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
  const logPath = path.join(TMP, 'app.log');
  const out = fs.openSync(logPath, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    cwd: ROOT, stdio: ['ignore', out, out], env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: DATA, DUMPBOX_STORAGE_DIR: STORAGE, DUMPBOX_SESSION_SECRET: require('node:crypto').randomBytes(48).toString('base64url') }
  });
  children.push(child);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/session')).ok) break; } catch {} await pause(100); }

  await check('B6 sealed links use HKDF v2 and cannot be copied between sessions', async () => {
    const setup = await call(base, '/api/setup', { method: 'POST', json: { username: 'p3owner', password: 'pw-phase3-1234' } });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const cookie = setup.cookie;
    await call(base, '/api/admin/settings/features', { method: 'PATCH', cookie, json: { universalDropEnabled: true } });
    const a = await call(base, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'A' } });
    const b = await call(base, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'B' } });
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    const db = new Database(path.join(DATA, 'dumpbox.db'));
    const rows = db.prepare('SELECT id,token_sealed,token_hash FROM universal_drop_sessions ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.ok(rows[0].token_sealed.startsWith('v2.'), rows[0].token_sealed.slice(0, 3));
    assert.notEqual(rows[0].token_sealed, rows[1].token_sealed);
    const detailB = await call(base, '/api/universal-drop/sessions/' + b.body.session.id, { cookie });
    assert.equal(detailB.body.session.token, b.body.session.token);
    db.prepare('UPDATE universal_drop_sessions SET token_sealed=? WHERE id=?').run(rows[0].token_sealed, rows[1].id);
    const poisoned = await call(base, '/api/universal-drop/sessions/' + b.body.session.id, { cookie });
    assert.equal(poisoned.body.session.token, null, 'a sealed blob copied from another session must not reveal a link');
    db.close();
  });

  await check('B4 folder mirror rollback keeps DB and mirror consistent under injected FS failure', async () => {
    const evidence = phase23BehavioralEvidence();
    assert.match(evidence, /PASS B4\/W-3 failed folder MOVE restores DB and prunes empty mirror dirs/);
    assert.match(evidence, /PASS concurrent MOVE yields one winner and consistent DB\/disk state/);
  });

  await check('B5 service exposes reservation-based preflight and enforces quota', async () => {
    const { createUniversalDropService } = require(path.join(ROOT, 'backend/core/universal-drop-service.js'));
    const fakeDb = { prepare(sql) {
      if (sql.includes('universal_drop_files')) return { get: () => ({ bytes: 0 }) };
      if (sql.includes('quota_reservations')) return { get: () => ({ quota_bytes: 100, managed_used: 0, provider_used: 0, reserved: 0 }) };
      throw new Error('unexpected SQL: ' + sql);
    } };
    const svc = createUniversalDropService({ db: fakeDb, activeRoot: STORAGE, secret: 'x'.repeat(48) });
    assert.equal(typeof svc.createUploadReservation, 'function', 'reservation preflight is exported');
    assert.equal(typeof svc.releaseUploadReservation, 'function', 'reservation release is exported');
    assert.throws(() => svc.precheckUpload({ user_id: 1, max_total_bytes: 20 * 1024 * 1024, received_bytes: 0 }, 3 * 1024 * 1024),
      error => error.status === 413 && error.code === 'QUOTA_EXCEEDED');
    assert.doesNotThrow(() => svc.precheckUpload({ user_id: 1, max_total_bytes: 20 * 1024 * 1024, received_bytes: 0 }, 2 * 1024 * 1024 + 50));
  });

  await check('B3 backup settings strip secret-like keys', async () => {
    const { scrubBackupSettings } = require(path.join(ROOT, 'backend/core/admin-settings.js'));
    const safe = scrubBackupSettings({ httpPort: 3070, smbInterfaces: ['10.0.0.5'], secret: 's', api_token: 't', dbPassword: 'p' });
    assert.deepEqual(safe, { httpPort: 3070, smbInterfaces: ['10.0.0.5'] });
  });

  await check('B7 WebDAV temp cleanup and control-character folder validation', async () => {
    const evidence = phase23BehavioralEvidence();
    assert.match(evidence, /PASS B7 missing-destination PUT returns 409 and cleans temp files/);
    assert.match(evidence, /PASS B7 injected link failure rolls back WebDAV PUT/);
    const { cleanFolderPath } = require(path.join(ROOT, 'backend/core/db.js'));
    assert.equal(cleanFolderPath('Photos/2026'), 'Photos/2026');
    assert.throws(() => cleanFolderPath('Photos/bad\x7fname'), /Invalid folder path/);
  });

  await check('B8 password change revokes WebDAV credentials', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, password TEXT);
      CREATE TABLE sessions(sid TEXT, sess TEXT);
      CREATE TABLE native_sessions(id INTEGER, user_id INTEGER, revoked_at INTEGER, access_token_hash TEXT);
      CREATE TABLE device_credentials(id INTEGER, user_id INTEGER, revoked_at TEXT);
      CREATE TABLE webdav_credentials(id INTEGER, user_id INTEGER, revoked_at TEXT);`);
    db.prepare('INSERT INTO users(id,username,password) VALUES(1,?,?)').run('p3', 'old-hash');
    db.prepare('INSERT INTO webdav_credentials(id,user_id,revoked_at) VALUES(1,1,NULL)').run();
    db.prepare('INSERT INTO device_credentials(id,user_id,revoked_at) VALUES(1,1,NULL)').run();
    const sessions = require(path.join(ROOT, 'backend/core/sessions.js'));
    const result = sessions.setPasswordAndRevokeOtherSessions(db, {
      userId: 1, expectedHash: 'old-hash', nextHash: 'new-hash', currentSid: 'current', onChanged() {}
    });
    assert.equal(result.changed, true);
    assert.equal(result.webdavRevoked, 1);
    assert.equal(db.prepare('SELECT revoked_at FROM webdav_credentials WHERE id=1').get().revoked_at !== null, true);
    assert.equal(db.prepare('SELECT password FROM users WHERE id=1').get().password, 'new-hash');
    db.close();
  });

  await check('W-01/C-03 native password change revokes every browser and native session', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, password TEXT);
      CREATE TABLE sessions(sid TEXT, sess TEXT);
      CREATE TABLE native_sessions(id INTEGER, user_id INTEGER, revoked_at INTEGER, access_token_hash TEXT UNIQUE);
      CREATE TABLE device_credentials(id INTEGER, user_id INTEGER, revoked_at TEXT);
      CREATE TABLE webdav_credentials(id INTEGER, user_id INTEGER, revoked_at TEXT);`);
    db.prepare('INSERT INTO users(id,username,password) VALUES(1,?,?)').run('p3', 'old-hash');
    const sess = id => JSON.stringify({ user: { id }, cookie: { expires: new Date(Date.now() + 3600000).toISOString() } });
    for (const sid of ['browser-a', 'browser-b']) db.prepare('INSERT INTO sessions(sid,sess) VALUES(?,?)').run(sid, sess(1));
    db.prepare('INSERT INTO sessions(sid,sess) VALUES(?,?)').run('other-user', sess(2));
    db.prepare('INSERT INTO native_sessions(id,user_id,revoked_at,access_token_hash) VALUES(1,1,NULL,?)').run('hash-native-a');
    db.prepare('INSERT INTO native_sessions(id,user_id,revoked_at,access_token_hash) VALUES(2,1,NULL,?)').run('hash-native-b');
    const sessions = require(path.join(ROOT, 'backend/core/sessions.js'));
    const result = sessions.setPasswordAndRevokeOtherSessions(db, {
      userId: 1, expectedHash: 'old-hash', nextHash: 'new-hash', currentSid: null, onChanged() {}
    });
    assert.equal(result.changed, true);
    assert.equal(result.revoked, 2, 'null currentSid must revoke all browser sessions of that user');
    assert.equal(result.nativeRevoked, 2);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sessions WHERE sid IN (?,?)').get('browser-a', 'browser-b').c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sessions WHERE sid=?').get('other-user').c, 1);
    const hashes = db.prepare('SELECT access_token_hash FROM native_sessions ORDER BY id').all().map(r => r.access_token_hash);
    assert.deepEqual(hashes, ['revoked:1', 'revoked:2'], 'every revoked native row needs a unique hash');
    assert.equal(new Set(hashes).size, 2);
    db.close();
  });

  await check('D13 isolated backup/restore drill passed', async () => {
    const result = require('node:child_process').execFileSync(process.execPath,
      [path.join(ROOT, 'scripts/test-backup-restore-drill.js')], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
    assert.match(result, /D13 drill passed/);
  });

  console.log(`\n${passed} Phase 3 targeted checks passed.`);
})().catch(error => { console.error(error.stack || error); try { console.error(fs.readFileSync(path.join(TMP, 'app.log'), 'utf8').slice(-2000)); } catch {} process.exitCode = 1; }).finally(async () => {
  for (const c of children) if (c.exitCode === null) { c.kill('SIGTERM'); await Promise.race([new Promise(r => c.once('exit', r)), pause(4000)]); if (c.exitCode === null) { c.kill('SIGKILL'); await Promise.race([new Promise(r => c.once('exit', r)), pause(1000)]); } }
  try { require('node:child_process').execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
});
