#!/usr/bin/env node
/* Phase 4 behavioural checks: public preview/WebDAV GET isolation + credential revocation. */
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'phase4-content-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
const children = [];
let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function call(base, route, { method = 'GET', json, cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  if (!['GET', 'HEAD'].includes(method) && !h.Origin) h.Origin = base;
  const r = await fetch(base + route, { method, headers: h, body: json === undefined ? body : JSON.stringify(json), redirect: 'manual' });
  const text = await r.text();
  let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  return { status: r.status, body: parsed, text, headers: r.headers,
    cookie: set.length ? set.map(c => c.split(';')[0]).join('; ') : null };
}

(async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
  const log = path.join(TMP, 'backend.log');
  const out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    cwd: ROOT, stdio: ['ignore', out, out],
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: DATA, DUMPBOX_STORAGE_DIR: STORAGE,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') }
  });
  children.push(child);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/session')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }

  const setup = await call(base, '/api/setup', { method: 'POST', json: { username: 'phase4owner', password: 'pw-phase4-owner' } });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const cookie = setup.cookie;
  const db = new Database(path.join(DATA, 'dumpbox.db'));

  const uploadForm = async (name, content) => {
    const form = new FormData();
    const types = { 'preview.html': 'text/html', 'icon.svg': 'image/svg+xml', 'script.js': 'text/javascript', 'notes.txt': 'text/plain' };
    form.append('files', new Blob([content], { type: types[name] || 'text/plain' }), name);
    return call(base, '/api/v1/files', { method: 'POST', cookie, body: form });
  };
  assert.equal((await uploadForm('preview.html', '<script>window.x=1</script>')).status, 201);
  assert.equal((await uploadForm('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).status, 201);
  assert.equal((await uploadForm('script.js', 'alert(1)')).status, 201);
  assert.equal((await uploadForm('notes.txt', 'ordinary content')).status, 201);
  const files = db.prepare('SELECT id,original_name,folder FROM files ORDER BY id').all();
  assert.equal(files.length, 4, JSON.stringify(files));
  const byName = Object.fromEntries(files.map(f => [f.original_name, f]));

  const createShare = async fileId => {
    const r = await call(base, '/api/v1/shares', { method: 'POST', cookie, json: { fileId } });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    const data = r.body.data || r.body;
    const token = (data.url || '').split('/').pop() || data.share?.token || data.token;
    assert.ok(token, JSON.stringify(r.body));
    return token;
  };
  const htmlShare = await createShare(byName['preview.html'].id);
  const svgShare = await createShare(byName['icon.svg'].id);
  const jsShare = await createShare(byName['script.js'].id);
  const txtShare = await createShare(byName['notes.txt'].id);

  for (const [name, token] of [['HTML', htmlShare], ['SVG', svgShare], ['JavaScript', jsShare]]) {
    const preview = await call(base, `/api/public/share/${token}/preview`);
    assert.equal(preview.status, 200, `${name}: ${JSON.stringify(preview.body)}`);
    assert.match(preview.headers.get('content-security-policy') || '', /sandbox/, `${name} preview CSP`);
    assert.match(preview.headers.get('content-security-policy') || '', /default-src 'none'/, `${name} preview CSP`);
    assert.equal(preview.headers.get('x-frame-options'), 'SAMEORIGIN', `${name} frame protection`);
  }
  pass('public share previews for HTML, SVG and JavaScript carry sandbox CSP and frame denial');

  const missing = await call(base, '/api/public/share/not-a-real-token/preview');
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type') || '', /json/);
  assert.ok(!/<script/i.test(missing.text));
  pass('preview error responses stay JSON and cannot execute active content');

  const download = await call(base, `/api/public/share/${txtShare}/download`);
  assert.equal(download.status, 200, JSON.stringify(download.body));
  assert.equal(download.text, 'ordinary content');
  pass('legitimate share downloads still work');

  db.prepare("UPDATE files SET folder=''").run();
  const cred = await call(base, '/api/v1/webdav/credentials', { method: 'POST', cookie, json: { label: 'phase4-preview' } });
  assert.equal(cred.status, 201, JSON.stringify(cred.body));
  const payload = cred.body.data || cred.body;
  const auth = 'Basic ' + Buffer.from(`${payload.username}:${payload.token}`).toString('base64');
  const wd = (target, headers = {}) => fetch(`${base}/webdav/${target}`, { headers: { authorization: auth, ...headers }, redirect: 'manual' });

  for (const [name, mode] of [['preview.html', /sandbox/], ['icon.svg', /sandbox/], ['script.js', /sandbox/]]) {
    const res = await wd(name);
    assert.equal(res.status, 200, `${name}: ${res.status} body=${(await res.text()).slice(0, 120)} rows=${JSON.stringify(db.prepare('SELECT folder,original_name FROM files').all())}`);
    assert.match(res.headers.get('content-security-policy') || '', mode, `${name} WebDAV GET CSP`);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
  }
  const normal = await wd('notes.txt');
  assert.equal(normal.status, 200);
  assert.equal(await normal.text(), 'ordinary content');
  const range = await wd('notes.txt', { Range: 'bytes=0-7' });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'ordinary');
  const missingWd = await wd('does-not-exist.txt');
  assert.ok([404, 410].includes(missingWd.status));
  assert.ok(!/<script/i.test(await missingWd.text()));
  pass('WebDAV GET isolates active content while ranges, ordinary files and errors remain usable');

  // IR-01: device credentials must die on password change.
  const device = await call(base, '/api/v1/devices', { method: 'POST', cookie, json: { name: 'phase4-device', scopes: ['files:read'] } });
  assert.equal(device.status, 201, JSON.stringify(device.body));
  const deviceToken = device.body.token;
  const bearer = token => call(base, '/api/v1/files', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await bearer(deviceToken)).status, 200);
  const other = await call(base, '/api/admin/users', { method: 'POST', cookie,
    json: { username: 'phase4other', password: 'pw-phase4-other', role: 'USER' } });
  assert.ok([200, 201].includes(other.status), JSON.stringify(other.body));
  const otherId = other.body.user?.id || other.body.id;
  assert.ok(otherId);
  const otherToken = 'dbx_dev_' + crypto.randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO device_credentials(user_id,device_name,token_hash,scopes,created_at)
    VALUES(?,?,?,?,?)`).run(otherId, 'other-device', crypto.createHash('sha256').update(otherToken).digest('hex'), '["files:read"]', new Date().toISOString());

  const badChange = await call(base, '/api/v1/users/me/password', { method: 'POST', cookie,
    json: { currentPassword: 'wrong-password', newPassword: 'pw-phase4-new' } });
  assert.equal(badChange.status, 401);
  assert.equal((await bearer(deviceToken)).status, 200, 'failed password change must not revoke credentials');
  pass('failed password change leaves credentials intact');

  const changed = await call(base, '/api/v1/users/me/password', { method: 'POST', cookie,
    json: { currentPassword: 'pw-phase4-owner', newPassword: 'pw-phase4-new' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((await bearer(deviceToken)).status, 401, 'old device credential must stop working');
  assert.equal((await bearer(otherToken)).status, 200, "another user's device credential must remain valid");
  const revokedCount = db.prepare('SELECT COUNT(*) c FROM device_credentials WHERE user_id=1 AND revoked_at IS NOT NULL').get().c;
  assert.ok(revokedCount >= 1);
  pass('password change revokes device credentials without affecting other users');

  db.close();
  console.log(`\n${passed} Phase 4 content-isolation and credential checks passed.`);
})().catch(error => { console.error('FAIL ' + (error.stack || error.message)); process.exitCode = 1; }).finally(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => { child.once('exit', resolve); setTimeout(resolve, 3000); });
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }
  try { require('node:child_process').execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
});
