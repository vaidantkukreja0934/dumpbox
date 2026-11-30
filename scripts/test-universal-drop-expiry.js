#!/usr/bin/env node
/* Universal Drop automatic expiry: deterministic behavioural checks on disposable data. */
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join('/tmp/opencode', 'udrop-expiry-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
const ACTIVE = path.join(STORAGE, 'active');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
const SECRET = 'universal-drop-expiry-test-secret-32b';
process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;
process.env.DUMPBOX_SESSION_SECRET = SECRET;
const createUniversalDropService = (...args) =>
  require('../backend/core/universal-drop-service').createUniversalDropService(...args);
const logs = { app: path.join(TMP, 'app.log'), receiver: path.join(TMP, 'receiver.log') };
const children = [];
let passed = 0;

process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;
process.env.DUMPBOX_SESSION_SECRET = SECRET;

const check = async (name, fn) => {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (error) { console.error(' FAIL  ' + name + '\n       ' + error.stack); throw error; }
};

const freePort = () => new Promise(resolve => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
});

const waitFor = async (url, label, log) => {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(url); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`${label} did not start\n${fs.readFileSync(log, 'utf8').slice(-2000)}`);
};

async function call(base, route, { method = 'GET', json, cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  if (!['GET', 'HEAD'].includes(method) && !h.Origin) h.Origin = base;
  const response = await fetch(base + route, { method, headers: h, body: json === undefined ? body : JSON.stringify(json) });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  return { status: response.status, body: parsed, cookie: set.length ? set.map(c => c.split(';')[0]).join('; ') : null };
}

const form = (files) => {
  const body = new FormData();
  for (const [name, content] of files) body.append('files', new Blob([content], { type: 'text/plain' }), name);
  return body;
};

(async () => {
  const appPort = await freePort();
  const recvPort = await freePort();
  const APP = `http://127.0.0.1:${appPort}`;
  const RECV = `http://127.0.0.1:${recvPort}`;
  const env = {
    ...process.env,
    DUMPBOX_DATA_DIR: DATA, DUMPBOX_STORAGE_DIR: STORAGE,
    DUMPBOX_SESSION_SECRET: SECRET,
    DUMPBOX_UNIVERSAL_DROP_PORT: String(recvPort), DUMPBOX_UNIVERSAL_DROP_HOST: '127.0.0.1',
    DUMPBOX_SYSTEMD_UNIT: 'dumpbox-expiry-test.service', DUMPBOX_SYSTEMD_SCOPE: 'user',
    PORT: String(appPort), HOST: '127.0.0.1'
  };
  delete env.DUMPBOX_COOKIE_SECURE;
  delete env.DUMPBOX_TRUST_PROXY;
  const startApp = (logPath = logs.app) => {
    const out = fs.openSync(logPath, 'a');
    const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
      cwd: ROOT, env, stdio: ['ignore', out, out]
    });
    children.push(child);
    return child;
  };
  console.log(`Universal Drop expiry tests (app ${appPort}, receiver ${recvPort}, data ${TMP})`);
  let appChild = startApp();
  await waitFor(APP + '/api/session', 'app', logs.app);
  const out = fs.openSync(logs.receiver, 'w');
  children.push(spawn(process.execPath, [path.join(ROOT, 'backend/universal-drop-receiver.js')], {
    cwd: ROOT, env, stdio: ['ignore', out, out]
  }));
  await waitFor(RECV + '/u/health', 'receiver', logs.receiver);

  const db = new Database(path.join(DATA, 'dumpbox.db'));
  const service = createUniversalDropService({ db, activeRoot: ACTIVE, secret: SECRET });
  const past = () => new Date(Date.now() - 1000).toISOString();
  const expireNow = id => db.prepare('UPDATE universal_drop_sessions SET expires_at=? WHERE id=?').run(past(), id);
  let cookie;
  let acceptedSession, acceptedToken, pendingSession, pendingToken, revokedId;

  try {
    await check('setup enables Universal Drop with a synthetic owner', async () => {
      const setup = await call(APP, '/api/setup', { method: 'POST', json: { username: 'expiry_owner', password: 'pw-expiry-1234' } });
      assert.equal(setup.status, 200, JSON.stringify(setup.body));
      cookie = setup.cookie;
      const patch = await call(APP, '/api/admin/settings/features', { method: 'PATCH', cookie, json: { universalDropEnabled: true } });
      assert.equal(patch.status, 200, JSON.stringify(patch.body));
      assert.ok(cookie);
    });

    await check('1. a valid link appears in the owner list before expiry', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Active link', expiresInHours: 24 } });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      acceptedSession = created.body.session.id;
      acceptedToken = created.body.session.token;
      const list = await call(APP, '/api/universal-drop', { cookie });
      assert.equal(list.status, 200);
      assert.ok(list.body.sessions.some(s => s.id === acceptedSession && s.status === 'active'));
    });

    await check('8. accepted files survive expiry: commit one file first', async () => {
      const uploaded = await call(RECV, `/u/${acceptedToken}/files`, { method: 'POST', body: form([['keep.txt', 'accepted bytes']]) });
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
      const detail = await call(APP, `/api/universal-drop/sessions/${acceptedSession}`, { cookie });
      const file = detail.body.files[0];
      const accepted = await call(APP, `/api/universal-drop/sessions/${acceptedSession}/files/${file.id}/accept`, { method: 'POST', cookie, json: { folder: '@dump' } });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal(db.prepare('SELECT COUNT(*) c FROM files WHERE id=?').get(accepted.body.fileId).c, 1);
    });

    await check('9. a second link holds a pending staged upload for cleanup', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Pending link', expiresInHours: 24 } });
      assert.equal(created.status, 201);
      pendingSession = created.body.session.id;
      pendingToken = created.body.session.token;
      const uploaded = await call(RECV, `/u/${pendingToken}/files`, { method: 'POST', body: form([['temp.txt', 'temporary bytes']]) });
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
      const row = db.prepare("SELECT staged_name FROM universal_drop_files WHERE session_id=? AND status='pending'").get(pendingSession);
      assert.ok(row);
      assert.ok(fs.existsSync(path.join(ACTIVE, row.staged_name)));
    });

    await check('14. manual revocation is immediately terminal and distinct from expiry', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Revoked link', expiresInHours: 24 } });
      revokedId = created.body.session.id;
      const revokedToken = created.body.session.token;
      assert.equal((await call(APP, `/api/universal-drop/sessions/${revokedId}`, { method: 'DELETE', cookie })).status, 200);
      const list = await call(APP, '/api/universal-drop', { cookie });
      assert.ok(!list.body.sessions.some(s => s.id === revokedId), 'revoked link must vanish from the owner list');
      assert.equal((await call(APP, `/api/universal-drop/sessions/${revokedId}`, { cookie })).status, 404);
      const row = db.prepare('SELECT * FROM universal_drop_sessions WHERE id=?').get(revokedId);
      assert.ok(row.revoked_at, 'revoked_at must remain distinct from expiry');
      assert.equal(service.statusOf(row), 'revoked');
      assert.equal(service.resolvePublic(revokedToken), null);
      assert.ok([404, 410].includes((await call(RECV, `/u/${revokedToken}`)).status));
      assert.equal((await call(RECV, `/u/${revokedToken}/info`)).status, 404);
      const late = await call(RECV, `/u/${revokedToken}/files`, { method: 'POST', body: form([['revoked-late.txt', 'x']]) });
      assert.ok([404, 410].includes(late.status), JSON.stringify(late.body));
    });

    await check('14a. revocation releases pending reservations', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Reservation revoke', expiresInHours: 24 } });
      const id = created.body.session.id;
      db.prepare(`INSERT INTO quota_reservations (user_id,operation,bytes,created_at,expires_at)
        VALUES (1,?,1024,datetime('now'),datetime('now','+30 minutes'))`).run(`universal_drop_upload:${id}`);
      assert.equal((await call(APP, `/api/universal-drop/sessions/${id}`, { method: 'DELETE', cookie })).status, 200);
      assert.equal(db.prepare('SELECT 1 FROM quota_reservations WHERE operation=?').get(`universal_drop_upload:${id}`), undefined);
    });

    await check('14b. accepted files survive revocation', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Accepted then revoked', expiresInHours: 24 } });
      const id = created.body.session.id;
      const uploaded = await call(RECV, `/u/${created.body.session.token}/files`, { method: 'POST', body: form([['keep-after-revoke.txt', 'safe bytes']]) });
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
      const detail = await call(APP, `/api/universal-drop/sessions/${id}`, { cookie });
      const accepted = await call(APP, `/api/universal-drop/sessions/${id}/files/${detail.body.files[0].id}/accept`, { method: 'POST', cookie, json: { folder: '@dump' } });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal((await call(APP, `/api/universal-drop/sessions/${id}`, { method: 'DELETE', cookie })).status, 200);
      assert.ok(db.prepare("SELECT 1 FROM files WHERE original_name='keep-after-revoke.txt'").get(), 'accepted file must survive revocation');
    });

    await check('13. another owner has an active link that cleanup must not touch', async () => {
      const created = await call(APP, '/api/admin/users', { method: 'POST', cookie, json: { username: 'expiry_other', password: 'dumpbox-test-password-expiry-fixture-c15e6d', quotaGb: 1 } });
      assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
      const login = await call(APP, '/api/login', { method: 'POST', json: { username: 'expiry_other', password: 'dumpbox-test-password-expiry-fixture-c15e6d' } });
      assert.equal(login.status, 200);
      const session = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie: login.cookie, json: { label: 'Other owner', expiresInHours: 24 } });
      assert.equal(session.status, 201, JSON.stringify(session.body));
      assert.ok(db.prepare('SELECT 1 FROM universal_drop_sessions WHERE id=?').get(session.body.session.id));
    });

    await check('2. at the exact expiry boundary the receiver cannot use the link', async () => {
      const T = Date.parse('2026-11-26T12:00:00.000Z');
      const clock = createUniversalDropService({ db, activeRoot: ACTIVE, secret: SECRET, now: () => T });
      const created = clock.createSession({ userId: 1, label: 'Clock boundary', expiresInHours: 1, maxFileBytes: 1024, maxTotalBytes: 4096 });
      const row = db.prepare('SELECT * FROM universal_drop_sessions WHERE id=?').get(created.session.id);
      const boundary = Date.parse(row.expires_at);
      assert.equal(clock.statusOf(row), 'active');
      assert.equal(clock.statusOf(row, boundary - 1), 'active');
      assert.equal(clock.statusOf(row, boundary), 'expired');
      assert.equal(clock.resolvePublic(created.token, { at: boundary - 1 })?.id, created.session.id);
      assert.equal(clock.resolvePublic(created.token, { at: boundary }), null);
      db.prepare('DELETE FROM universal_drop_sessions WHERE id=?').run(created.session.id);
    });

    // Move both owner-A links past the authoritative server deadline.
    expireNow(acceptedSession);
    expireNow(pendingSession);

    await check('3. expired links disappear automatically from the owner list', async () => {
      const list = await call(APP, '/api/universal-drop', { cookie });
      assert.equal(list.status, 200);
      assert.ok(!list.body.sessions.some(s => s.id === acceptedSession || s.id === pendingSession));
      assert.ok(!list.body.sessions.some(s => s.id === revokedId), 'revoked link must also be absent');
    });

    await check('4. the expired link stays absent after a page refresh and detail fetch', async () => {
      for (let i = 0; i < 2; i++) {
        const list = await call(APP, '/api/universal-drop', { cookie });
        assert.ok(!list.body.sessions.some(s => s.id === acceptedSession));
        const detail = await call(APP, `/api/universal-drop/sessions/${acceptedSession}`, { cookie });
        assert.equal(detail.status, 404, JSON.stringify(detail.body));
      }
    });

    await check('5. the expired link stays absent after a backend restart', async () => {
      appChild.kill('SIGTERM');
      await new Promise(r => appChild.once('exit', r));
      appChild = startApp();
      await waitFor(APP + '/api/session', 'app restart', logs.app);
      const login = await call(APP, '/api/login', { method: 'POST', json: { username: 'expiry_owner', password: 'pw-expiry-1234' } });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      const list = await call(APP, '/api/universal-drop', { cookie: login.cookie });
      assert.ok(!list.body.sessions.some(s => s.id === acceptedSession));
      cookie = login.cookie;
    });

    await check('6. a receiver cannot upload through an expired link', async () => {
      const upload = await call(RECV, `/u/${acceptedToken}/files`, { method: 'POST', body: form([['late.txt', 'too late']]) });
      assert.equal(upload.status, 410, JSON.stringify(upload.body));
      assert.equal(db.prepare("SELECT COUNT(*) c FROM universal_drop_files WHERE original_name='late.txt'").get().c, 0);
    });

    await check('7. other receiver operations cannot bypass expiry enforcement', async () => {
      assert.ok([404, 410].includes((await call(RECV, `/u/${acceptedToken}`)).status));
      assert.equal((await call(RECV, `/u/${acceptedToken}/info`)).status, 404);
      assert.equal((await call(RECV, `/u/${pendingToken}/info`)).status, 404);
      assert.equal(service.resolvePublic(acceptedToken), null);
      const row = db.prepare('SELECT * FROM universal_drop_sessions WHERE id=?').get(acceptedSession);
      assert.throws(() => service.createUploadReservation(row, { declaredBytes: 8 }), e => e.status === 410);
    });

    await check('10. cleanup deletes the historical rows but never accepted files', async () => {
      const terminalBefore = db.prepare(`SELECT COUNT(*) c FROM universal_drop_sessions
        WHERE revoked_at IS NOT NULL OR (closed_at IS NULL AND expires_at<=?)`).get(new Date().toISOString()).c;
      const result = service.expireSessions();
      // Do not assert an exact count: the app's own maintenance worker may
      // already have retired some rows. Bound it by the pre-cleanup population
      // and prove the real guarantee with the row-absence assertions below.
      assert.ok(result.expired >= 0 && result.expired <= terminalBefore, JSON.stringify(result));
      assert.equal(db.prepare('SELECT 1 FROM universal_drop_sessions WHERE id=?').get(acceptedSession), undefined);
      assert.equal(db.prepare('SELECT 1 FROM universal_drop_sessions WHERE id=?').get(pendingSession), undefined);
      assert.equal(db.prepare('SELECT 1 FROM universal_drop_sessions WHERE id=?').get(revokedId), undefined, 'revoked rows are retired too');
      assert.ok(db.prepare("SELECT 1 FROM files WHERE original_name='keep.txt'").get(), 'accepted file must survive');
    });

    await check('11. repeated cleanup runs are idempotent', async () => {
      const again = service.expireSessions();
      assert.equal(again.expired, 0);
      assert.equal(db.prepare('SELECT 1 FROM universal_drop_sessions WHERE id=?').get(revokedId), undefined);
    });

    await check('12. concurrent receiver requests and expiry cleanup cannot create a race', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Race link', expiresInHours: 24 } });
      assert.equal(created.status, 201);
      const id = created.body.session.id;
      const token = created.body.session.token;
      expireNow(id);
      // Cleanup is synchronous SQLite work; interleave it deterministically
      // between the two in-flight async upload requests rather than pretending
      // two synchronous calls are parallel threads.
      const results = await Promise.allSettled([
        call(RECV, `/u/${token}/files`, { method: 'POST', body: form([['race1.txt', 'a']]) }),
        call(RECV, `/u/${token}/files`, { method: 'POST', body: form([['race2.txt', 'b']]) }),
        Promise.resolve(service.expireSessions()),
        Promise.resolve(service.expireSessions())
      ]);
      for (const result of results) {
        if (result.status === 'rejected') continue;
        const value = result.value;
        if (value && value.status !== undefined) assert.ok(value.status === 410 || value.status === 404, JSON.stringify(value.body));
      }
      assert.equal(db.prepare("SELECT COUNT(*) c FROM universal_drop_files WHERE original_name LIKE 'race%' AND status='pending'").get().c, 0);
      assert.ok(db.prepare("SELECT 1 FROM files WHERE original_name='keep.txt'").get());
    });

    await check('9b. pending staged bytes are unlinked safely', async () => {
      const row = db.prepare("SELECT staged_name FROM universal_drop_files WHERE original_name='temp.txt'").get();
      assert.equal(row, undefined, 'quarantine row cascaded with the session');
      assert.equal(fs.readdirSync(ACTIVE).filter(n => n.includes('dumpbox-upload-pending')).some(n => n.includes('temp')), false);
    });

    await check('10b. a failed temporary unlink does not delete accepted files', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Bad cleanup', expiresInHours: 24 } });
      const id = created.body.session.id;
      const uploaded = await call(RECV, `/u/${created.body.session.token}/files`, { method: 'POST', body: form([['stubborn.txt', 'x']]) });
      assert.equal(uploaded.status, 201);
      const staged = db.prepare("SELECT staged_name FROM universal_drop_files WHERE session_id=?").get(id).staged_name;
      fs.unlinkSync(path.join(ACTIVE, staged));
      fs.mkdirSync(path.join(ACTIVE, staged));
      expireNow(id);
      const result = service.expireSessions();
      assert.equal(result.expired >= 1, true);
      assert.equal(db.prepare('SELECT 1 FROM universal_drop_sessions WHERE id=?').get(id), undefined);
      assert.ok(db.prepare("SELECT 1 FROM files WHERE original_name='keep.txt'").get());
      fs.rmdirSync(path.join(ACTIVE, staged));
    });

    await check('15. an expired link cannot be revived by retries or client state', async () => {
      const list = await call(APP, '/api/universal-drop', { cookie });
      assert.ok(!list.body.sessions.some(s => s.id === acceptedSession));
      assert.equal((await call(RECV, `/u/${acceptedToken}/info`)).status, 404);
      assert.equal((await call(APP, `/api/universal-drop/sessions/${acceptedSession}`, { cookie })).status, 404);
      assert.equal(service.resolvePublic(acceptedToken), null);
    });

    console.log(`\n${passed} Universal Drop expiry checks passed.`);
  } finally {
    db.close();
    for (const child of children) { try { child.kill('SIGTERM'); } catch {} }
  }
})().catch(error => {
  console.error(error);
  for (const child of children) { try { child.kill('SIGTERM'); } catch {} }
  process.exitCode = 1;
});
