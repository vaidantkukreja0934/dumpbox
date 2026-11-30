#!/usr/bin/env node
/* Targeted Universal Drop integration checks: two real processes, disposable data dir. */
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
const TMP = fs.mkdtempSync(path.join('/tmp/opencode', 'udrop-test-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;
process.env.DUMPBOX_SESSION_SECRET = 'universal-drop-targeted-test-secret-32b';
const logs = { app: path.join(TMP, 'app.log'), receiver: path.join(TMP, 'receiver.log') };
const children = [];
let passed = 0;

const check = async (name, fn) => {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (error) { console.error(' FAIL  ' + name + '\n       ' + error.message); throw error; }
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
  return { status: response.status, body: parsed, cookie: set.length ? set.map(c => c.split(';')[0]).join('; ') : null, headers: response.headers };
}

const form = (files, senderName) => {
  const body = new FormData();
  for (const [name, content, type] of files) body.append('files', new Blob([content], { type: type || 'text/plain' }), name);
  if (senderName) body.append('senderName', senderName);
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
    DUMPBOX_SESSION_SECRET: 'universal-drop-targeted-test-secret-32b',
    DUMPBOX_UNIVERSAL_DROP_PORT: String(recvPort), DUMPBOX_UNIVERSAL_DROP_HOST: '127.0.0.1',
    DUMPBOX_SYSTEMD_UNIT: 'dumpbox-udrop-test.service', DUMPBOX_SYSTEMD_SCOPE: 'user',
    PORT: String(appPort), HOST: '127.0.0.1'
  };
  delete env.DUMPBOX_COOKIE_SECURE;
  delete env.DUMPBOX_TRUST_PROXY;
  const start = (script, log, extra = {}) => {
    const out = fs.openSync(log, 'w');
    const child = spawn(process.execPath, [path.join(ROOT, script)], {
      cwd: ROOT, env: { ...env, ...extra }, stdio: ['ignore', out, out]
    });
    children.push(child);
    return child;
  };
  console.log(`Universal Drop targeted tests (app ${appPort}, receiver ${recvPort}, data ${TMP})`);
  start('backend/server.js', logs.app);
  await waitFor(APP + '/api/session', 'app', logs.app);
  start('backend/universal-drop-receiver.js', logs.receiver);
  await waitFor(RECV + '/u/health', 'receiver', logs.receiver);

  const db = new Database(path.join(DATA, 'dumpbox.db'));
  const setSessionLimits = (id, file, total) => db.prepare('UPDATE universal_drop_sessions SET max_file_bytes=?, max_total_bytes=? WHERE id=?').run(file, total, id);

  try {
    let cookie;
    await check('setup creates admin and enables Universal Drop', async () => {
      const setup = await call(APP, '/api/setup', { method: 'POST', json: { username: 'udrop_owner', password: 'pw-owner-1234' } });
      assert.equal(setup.status, 200, JSON.stringify(setup.body));
      cookie = setup.cookie;
      assert.ok(cookie);
      const patch = await call(APP, '/api/admin/settings/features', { method: 'PATCH', cookie, json: { universalDropEnabled: true } });
      assert.equal(patch.status, 200, JSON.stringify(patch.body));
      const health = await call(RECV, '/u/health');
      assert.equal(health.body.enabled, true);
    });

    let token, sessionId;
    await check('owner creates a high-entropy receiving session', async () => {
      const created = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Test link', allowMultiple: true, maxFileGb: 1, maxTotalGb: 2 } });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      token = created.body.session.token;
      sessionId = created.body.session.id;
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(created.body.session.link, null, 'no public URL may be fabricated');
      const row = db.prepare('SELECT token_hash, token_sealed FROM universal_drop_sessions WHERE id=?').get(sessionId);
      assert.notEqual(row.token_hash, token);
      assert.match(row.token_hash, /^[a-f0-9]{64}$/);
      assert.ok(!row.token_sealed.includes(token));
      const second = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { labels: 'second' } });
      assert.notEqual(second.body.session.token, token);
      await call(APP, '/api/universal-drop/sessions/' + second.body.session.id, { method: 'DELETE', cookie });
    });

    await check('sender page and info resolve only the real token', async () => {
      const page = await call(RECV, '/u/' + token);
      assert.equal(page.status, 200);
      assert.match(page.body, /Universal Drop/);
      const info = await call(RECV, '/u/' + token + '/info');
      assert.equal(info.status, 200);
      assert.equal(info.body.ok, true);
      assert.equal(info.body.allowMultiple, true);
      const bogus = 'x'.repeat(43);
      assert.equal((await call(RECV, '/u/' + bogus + '/info')).status, 404);
      assert.equal((await call(RECV, '/u/not-a-token/info')).status, 404);
    });

    await check('single and multiple uploads are quarantined with sender names', async () => {
      const one = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['hello.txt', 'hello world']], 'Alex') });
      assert.equal(one.status, 201, JSON.stringify(one.body));
      assert.equal(one.body.uploaded, 1);
      const many = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['hello.txt', 'duplicate one'], ['second.txt', 'duplicate two']]) });
      assert.equal(many.status, 201, JSON.stringify(many.body));
      const detail = await call(APP, '/api/universal-drop/sessions/' + sessionId, { cookie });
      assert.equal(detail.body.files.length, 3);
      assert.deepEqual(detail.body.files.map(f => f.status), ['pending', 'pending', 'pending']);
      assert.equal(detail.body.files[2].senderName, 'Alex');
      assert.equal(db.prepare('SELECT COUNT(*) c FROM files').get().c, 0, 'quarantine must not enter the library');
      const staged = db.prepare('SELECT staged_name FROM universal_drop_files WHERE session_id=?').all(sessionId);
      assert.equal(new Set(staged.map(s => s.staged_name)).size, 3);
    });

    await check('uploaded filenames cannot become filesystem paths', async () => {
      const r = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['../../escape/evil.txt', 'nope']]) });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const row = db.prepare("SELECT original_name, staged_name FROM universal_drop_files WHERE session_id=? AND original_name LIKE '%evil%'").get(sessionId);
      assert.ok(row);
      assert.ok(!/[\\/]/.test(row.original_name), row.original_name);
      assert.ok(!row.original_name.startsWith('.'));
      assert.match(row.staged_name, /^\.dumpbox-upload-pending-\d+-[a-f0-9]{32}$/);
    });

    await check('per-file, session-total and quota limits are enforced', async () => {
      setSessionLimits(sessionId, 100, 1000);
      let r = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['big.txt', 'x'.repeat(200)]]) });
      assert.equal(r.status, 413);
      assert.equal(r.body.code, 'FILE_TOO_LARGE');
      setSessionLimits(sessionId, 500, 150);
      r = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['a.txt', 'x'.repeat(100)], ['b.txt', 'y'.repeat(100)]]) });
      assert.equal(r.status, 413);
      assert.equal(r.body.code, 'SESSION_FULL');
      const pendingBefore = db.prepare("SELECT COUNT(*) c FROM universal_drop_files WHERE session_id=? AND status='pending'").get(sessionId).c;
      db.prepare('UPDATE users SET quota_bytes=1 WHERE username=?').run('udrop_owner');
      r = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['quota.txt', 'x'.repeat(20)]]) });
      assert.equal(r.status, 413);
      assert.match(r.body.error, /quota/i);
      db.prepare('UPDATE users SET quota_bytes=? WHERE username=?').run(50 * 1024 ** 3, 'udrop_owner');
      const pendingAfter = db.prepare("SELECT COUNT(*) c FROM universal_drop_files WHERE session_id=? AND status='pending'").get(sessionId).c;
      assert.equal(pendingAfter, pendingBefore, 'rejected uploads must not leave pending rows');
    });

    await check('rate limits and origin checks reject abuse', async () => {
      const key = 'ud-session:' + sessionId;
      db.prepare('INSERT INTO request_budgets(bucket,window_started_at,request_count,blocked_until) VALUES(?,?,?,0) ON CONFLICT(bucket) DO UPDATE SET request_count=excluded.request_count, blocked_until=0').run(key, Date.now(), 60);
      let r = await call(RECV, '/u/' + token + '/files', { method: 'POST', body: form([['rate.txt', 'x']]) });
      assert.equal(r.status, 429);
      db.prepare('DELETE FROM request_budgets WHERE bucket=?').run(key);
      r = await call(RECV, '/u/' + token + '/files', { method: 'POST', headers: { Origin: 'https://malicious.example', 'Sec-Fetch-Site': 'cross-site' }, body: form([['origin.txt', 'x']]) });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, 'ORIGIN_REJECTED');
    });

    await check('receiver exposes no application, admin or storage routes', async () => {
      for (const route of ['/', '/admin', '/api/files', '/api/universal-drop', '/api/admin/settings', '/api/shares', '/files/1/download', '/request/' + token, '/r/room']) {
        const r = await call(RECV, route);
        assert.equal(r.status, 404, route);
      }
      const header = (await call(RECV, '/u/health')).headers;
      assert.equal(header.get('content-security-policy').includes("default-src 'none'"), true);
      assert.equal(header.get('x-frame-options'), 'DENY');
    });

    await check('owner can accept and delete quarantined files; Main App is intact', async () => {
      const detail = await call(APP, '/api/universal-drop/sessions/' + sessionId, { cookie });
      const file = detail.body.files.find(f => f.status === 'pending');
      const accepted = await call(APP, `/api/universal-drop/sessions/${sessionId}/files/${file.id}/accept`, { method: 'POST', cookie, json: { folder: '@dump' } });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.equal(db.prepare('SELECT COUNT(*) c FROM files').get().c, 1);
      const after = await call(APP, '/api/universal-drop/sessions/' + sessionId, { cookie });
      const next = after.body.files.find(f => f.status === 'pending');
      const rejected = await call(APP, `/api/universal-drop/sessions/${sessionId}/files/${next.id}/reject`, { method: 'POST', cookie, json: {} });
      assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
      assert.equal(db.prepare("SELECT status FROM universal_drop_files WHERE id=?").get(next.id).status, 'rejected');
      assert.equal((await call(APP, '/api/files', { cookie })).status, 200);
      assert.equal((await call(APP, '/api/shares', { cookie })).status, 200);
      const local = await call(APP, '/api/local/create', { method: 'POST', cookie, json: { peerId: 'udrop-check' } });
      assert.ok([200, 201].includes(local.status), JSON.stringify(local.body));
    });

    await check('sessions are isolated between accounts', async () => {
      const created = await call(APP, '/api/admin/users', { method: 'POST', cookie, json: { username: 'udrop_other', password: 'dumpbox-test-password-expiry-fixture-c15e6d', quotaGb: 1 } });
      assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
      const login = await call(APP, '/api/login', { method: 'POST', json: { username: 'udrop_other', password: 'dumpbox-test-password-expiry-fixture-c15e6d' } });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      assert.equal((await call(APP, '/api/universal-drop/sessions/' + sessionId, { cookie: login.cookie })).status, 404);
      assert.equal((await call(APP, `/api/universal-drop/sessions/${sessionId}/files/1/accept`, { method: 'POST', cookie: login.cookie, json: {} })).status, 404);
      const own = await call(APP, '/api/universal-drop', { cookie: login.cookie });
      assert.equal(own.body.sessions.length, 0);
    });

    await check('revoked and expired links stop working immediately', async () => {
      const revoked = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Revoked', expiresInHours: 24 } });
      const revokedToken = revoked.body.session.token;
      assert.equal((await call(APP, '/api/universal-drop/sessions/' + revoked.body.session.id, { method: 'DELETE', cookie })).status, 200);
      assert.equal((await call(RECV, '/u/' + revokedToken + '/info')).status, 404);
      assert.equal((await call(RECV, '/u/' + revokedToken + '/files', { method: 'POST', body: form([['x.txt', 'x']]) })).status, 410);
      assert.equal((await call(APP, '/api/universal-drop/sessions/' + revoked.body.session.id, { cookie })).status, 404);
      assert.ok(!(await call(APP, '/api/universal-drop', { cookie })).body.sessions.some(s => s.id === revoked.body.session.id), 'revoked link must vanish from owner list');
      assert.ok(db.prepare('SELECT revoked_at FROM universal_drop_sessions WHERE id=?').get(revoked.body.session.id).revoked_at, 'revocation state must remain distinct internally');

      const expired = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Expired' } });
      db.prepare('UPDATE universal_drop_sessions SET expires_at=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), expired.body.session.id);
      assert.equal((await call(RECV, '/u/' + expired.body.session.token + '/info')).status, 404);
      assert.equal((await call(RECV, '/u/' + expired.body.session.token + '/files', { method: 'POST', body: form([['x.txt', 'x']]) })).status, 410);
      const detail = await call(APP, '/api/universal-drop/sessions/' + expired.body.session.id, { cookie });
      assert.equal(detail.status, 404, JSON.stringify(detail.body));
      const list = await call(APP, '/api/universal-drop', { cookie });
      assert.ok(!list.body.sessions.some(s => s.id === expired.body.session.id), 'expired link must vanish from owner list');
    });

    await check('one-transfer links close after the first upload', async () => {
      const one = await call(APP, '/api/universal-drop/sessions', { method: 'POST', cookie, json: { label: 'Once', allowMultiple: false } });
      assert.equal((await call(RECV, '/u/' + one.body.session.token + '/files', { method: 'POST', body: form([['once.txt', 'x']]) })).status, 201);
      assert.equal((await call(RECV, '/u/' + one.body.session.token + '/info')).status, 404);
      assert.equal((await call(APP, '/api/universal-drop/sessions/' + one.body.session.id, { cookie })).body.session.status, 'closed');
    });

    await check('cleanup removes abandoned quarantine files', async () => {
      const service = require(path.join(ROOT, 'backend/core/universal-drop-service')).createUniversalDropService({
        db, activeRoot: path.join(STORAGE, 'active'), secret: 'universal-drop-targeted-test-secret-32b'
      });
      const created = service.createSession({ userId: 1, expiresInHours: 1, maxFileBytes: 1000, maxTotalBytes: 1000 });
      const staged = '.dumpbox-upload-pending-' + Date.now() + '-' + require('node:crypto').randomBytes(16).toString('hex');
      fs.writeFileSync(path.join(STORAGE, 'active', staged), 'orphan');
      assert.ok(service.cleanupOrphans({ graceMs: -1000 }).removed >= 1);
      assert.equal(fs.existsSync(path.join(STORAGE, 'active', staged)), false);
      assert.ok(created.token);
    });
  } finally {
    db.close();
  }

  console.log(`\n${passed} targeted Universal Drop checks passed.`);
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => { child.once('exit', resolve); setTimeout(resolve, 4000); });
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }
  if (TMP.startsWith('/tmp/opencode/udrop-test-') && process.env.UDROP_KEEP_TEST_DIR !== '1') {
    try { require('node:child_process').execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
    fs.rmSync(TMP, { recursive: true, force: true });
  }
});
