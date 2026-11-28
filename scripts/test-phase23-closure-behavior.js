#!/usr/bin/env node
/* Behavioural closure checks for residual Phase 2/3 findings (disposable fixtures only). */
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const { relPathForRow } = require('../backend/core/storage-ownership');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'phase23-behavior-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
const FLAG_LINK = path.join(TMP, 'link-fail');
const FLAG_RENAME = path.join(TMP, 'rename-fail');
const FLAG_CHMOD = path.join(TMP, 'chmod-fail');
const HOOK = path.join(TMP, 'fs-hook.js');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
fs.writeFileSync(HOOK, `'use strict';
const fs = require('node:fs');
const rename = fs.renameSync;
const link = fs.linkSync;
const chmod = fs.chmodSync;
fs.chmodSync = function (target, mode) {
  const flag = process.env.DUMPBOX_TEST_CHMOD_FAIL_FLAG;
  const match = process.env.DUMPBOX_TEST_CHMOD_FAIL_MATCH;
  if (flag && match && fs.existsSync(flag) && String(target).includes(match)) {
    const error = new Error('injected chmod failure');
    error.code = 'EIO';
    throw error;
  }
  return chmod.apply(this, arguments);
};
fs.renameSync = function (from, to) {
  const flag = process.env.DUMPBOX_TEST_RENAME_FAIL_FLAG;
  const match = process.env.DUMPBOX_TEST_RENAME_FAIL_MATCH;
  if (flag && match && fs.existsSync(flag) && String(to).includes(match)) {
    const error = new Error('injected filesystem failure');
    error.code = 'EIO';
    throw error;
  }
  return rename.apply(this, arguments);
};
fs.linkSync = function (from, to) {
  const flag = process.env.DUMPBOX_TEST_LINK_FAIL_FLAG;
  const match = process.env.DUMPBOX_TEST_LINK_FAIL_MATCH;
  if (flag && match !== undefined && fs.existsSync(flag) && (!match || String(to).includes(match))) {
    const error = new Error('injected link failure');
    error.code = 'EIO';
    throw error;
  }
  return link.apply(this, arguments);
};
`);

let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const pause = ms => new Promise(r => setTimeout(r, ms));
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
function chunked(base, route, headers, parts) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + route, { method: 'POST', headers: { Origin: base, 'Transfer-Encoding': 'chunked', ...headers } }, res => {
      let body = ''; res.on('data', c => body += c); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    for (const [name, content] of parts) {
      req.write(`--${boundaryOf(headers['Content-Type'])}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`);
      req.write(content);
      req.write('\r\n');
    }
    req.end(`--${boundaryOf(headers['Content-Type'])}--\r\n`);
  });
}
const boundaryOf = ct => (ct || '').split('boundary=')[1] || 'phase23';
const physical = row => path.join(STORAGE, 'active', relPathForRow(row, 'active'));

(async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
  const log = path.join(TMP, 'backend.log');
  const out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    cwd: ROOT, stdio: ['ignore', out, out],
    env: { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS || '', `--require ${HOOK}`].filter(Boolean).join(' '),
      PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: DATA, DUMPBOX_STORAGE_DIR: STORAGE,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_TEST_LINK_FAIL_FLAG: FLAG_LINK, DUMPBOX_TEST_LINK_FAIL_MATCH: '',
      DUMPBOX_TEST_RENAME_FAIL_FLAG: FLAG_RENAME, DUMPBOX_TEST_RENAME_FAIL_MATCH: '/phase23-dest/',
      DUMPBOX_TEST_CHMOD_FAIL_FLAG: FLAG_CHMOD, DUMPBOX_TEST_CHMOD_FAIL_MATCH: '/mkcol-prune-check' }
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  try {
    for (let i = 0; i < 120 && !exited; i++) {
      try { if ((await fetch(base + '/api/session')).ok) break; } catch {}
      await pause(100);
    }
    const setup = await call(base, '/api/setup', { method: 'POST', json: { username: 'phase23owner', password: 'pw-phase23-1234' } });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const cookie = setup.cookie;
    const db = new Database(path.join(DATA, 'dumpbox.db'));
    const uid = db.prepare("SELECT id FROM users WHERE username='phase23owner'").get().id;

    // --- W-2: chunked WebDAV PUT must pre-reserve quota before staging. ---
    db.prepare('UPDATE users SET quota_bytes=? WHERE id=?').run(2048, uid);
    const cred = await call(base, '/api/v1/webdav/credentials', { method: 'POST', cookie, json: { label: 'phase23' } });
    assert.equal(cred.status, 201, JSON.stringify(cred.body));
    const payload = cred.body.data || cred.body;
    const auth = 'Basic ' + Buffer.from(`${payload.username}:${payload.token}`).toString('base64');
    const wd = (target, options = {}) => fetch(`${base}/webdav/${target}`, {
      ...options, headers: { authorization: auth, ...(options.headers || {}) }, redirect: 'manual'
    });
    const rawPut = (target, body) => new Promise((resolve, reject) => {
      const req = http.request(`${base}/webdav/${target}`, {
        method: 'PUT', headers: { authorization: auth, Origin: base, 'Transfer-Encoding': 'chunked', 'Content-Type': 'text/plain' }
      }, res => { let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode, body: text })); });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
    const tempNames = () => fs.readdirSync(path.join(STORAGE, 'active')).filter(n => n.startsWith('.webdav-upload-'));
    const reservations = () => db.prepare('SELECT COUNT(*) c FROM quota_reservations WHERE user_id=? AND expires_at>?').get(uid, Date.now()).c;
    const beforeTemp = tempNames().length;
    const over = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/webdav/chunked-over.txt`, {
        method: 'PUT', headers: { authorization: auth, Origin: base, 'Transfer-Encoding': 'chunked', 'Content-Type': 'text/plain' }
      }, res => { let body = ''; res.on('data', c => body += c); res.on('end', () => resolve({ status: res.statusCode, body })); });
      req.on('error', reject);
      req.write('x'.repeat(9000));
      req.end();
    });
    assert.equal(over.status, 413, over.body);
    await pause(50);
    assert.equal(tempNames().length, beforeTemp, 'over-quota chunked PUT must not leave a staged temp file');
    assert.equal(reservations(), 0, 'over-quota chunked PUT must release its reservation');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM files WHERE original_name='chunked-over.txt'").get().c, 0);
    pass('W-2 chunked WebDAV PUT is quota-checked before staging');
    db.prepare('UPDATE users SET quota_bytes=? WHERE id=?').run(50 * 1024 * 1024 * 1024, uid);

    // --- B7 behavioural: missing destination temp cleanup, then success. ---
    const form = new FormData();
    form.append('files', new Blob(['hello webdav'], { type: 'text/plain' }), 'webdav-file.txt');
    const upload = await call(base, '/api/v1/files', { method: 'POST', cookie, body: form });
    assert.equal(upload.status, 201, JSON.stringify(upload.body));
    const row = db.prepare("SELECT * FROM files WHERE original_name='webdav-file.txt'").get();
    const file = physical(row);
    const saved = file + '.saved';
    fs.renameSync(file, saved);
    const goneRes = await rawPut('webdav-file.txt', 'replacement');
    assert.equal(goneRes.status, 409, goneRes.body);
    assert.equal(tempNames().length, 0, '409 path must clean up staged temp file');
    fs.renameSync(saved, file);
    pass('B7 missing-destination PUT returns 409 and cleans temp files');

    // --- B7 behavioural: injected link failure must roll back and clean temp. ---
    fs.writeFileSync(FLAG_LINK, '1');
    const linkRes = await wd('webdav-file.txt', {
      method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'should-rollback'
    });
    fs.rmSync(FLAG_LINK, { force: true });
    assert.ok(linkRes.status >= 500, `injected link failure should be 5xx, got ${linkRes.status}`);
    await linkRes.text();
    assert.equal(tempNames().length, 0, 'failed replacement must clean temp file');
    const afterLink = db.prepare('SELECT size FROM files WHERE id=?').get(row.id);
    assert.equal(afterLink.size, row.size, 'failed replacement must not change file row');
    pass('B7 injected link failure rolls back WebDAV PUT');

    // --- B4 / W-3 behavioural: folder move failure restores DB and prunes empty dirs. ---
    for (const name of ['phase23-dest', 'phase23-src']) {
      const r = await call(base, '/api/folders', { method: 'POST', cookie, json: { name, parent: '' } });
      assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    }
    const srcFolder = db.prepare("SELECT * FROM folders WHERE name='phase23-src'").get();
    const destFolder = db.prepare("SELECT * FROM folders WHERE name='phase23-dest'").get();
    const srcDir = path.join(STORAGE, 'active', 'u' + uid, 'FILES', 'phase23-src');
    assert.ok(fs.existsSync(srcDir), 'source folder exists on disk');
    fs.writeFileSync(FLAG_RENAME, '1');
    const moveRes = await wd('phase23-src', { method: 'MOVE', headers: { Destination: `${base}/webdav/phase23-dest/phase23-src`, Overwrite: 'F' } });
    fs.rmSync(FLAG_RENAME, { force: true });
    assert.ok(moveRes.status >= 500, `injected folder MOVE failure should be 5xx, got ${moveRes.status}`);
    await moveRes.text();
    const afterFolder = db.prepare('SELECT * FROM folders WHERE id=?').get(srcFolder.id);
    assert.equal(afterFolder.name, 'phase23-src', 'folder row restored after failed MOVE');
    assert.ok(!db.prepare('SELECT 1 FROM folders WHERE path=? AND name=?').get('phase23-dest', 'phase23-src'), 'no false destination folder row');
    assert.ok(fs.existsSync(srcDir), 'physical source folder preserved');
    const destDir = path.join(STORAGE, 'active', 'u' + uid, 'FILES', 'phase23-dest', 'phase23-src');
    assert.ok(!fs.existsSync(destDir), 'empty destination directory pruned after failed MOVE (W-3)');
    pass('B4/W-3 failed folder MOVE restores DB and prunes empty mirror dirs');

    // --- W-3 reviewer follow-up: failed WebDAV MKCOL must prune its mirror tree. ---
    const mkcolPath = path.join(STORAGE, 'active', 'u' + uid, 'FILES', 'mkcol-prune-check');
    fs.writeFileSync(FLAG_CHMOD, '1');
    const mkcolRes = await wd('mkcol-prune-check', { method: 'MKCOL' });
    fs.rmSync(FLAG_CHMOD, { force: true });
    assert.ok(mkcolRes.status >= 500, `injected MKCOL chmod failure should be 5xx, got ${mkcolRes.status}`);
    await mkcolRes.text();
    assert.equal(db.prepare("SELECT COUNT(*) c FROM folders WHERE name='mkcol-prune-check'").get().c, 0,
      'failed MKCOL must roll back the folder row');
    assert.ok(!fs.existsSync(mkcolPath), 'failed MKCOL must prune the empty mirror directory');
    pass('W-3 failed WebDAV MKCOL rolls back DB and prunes empty mirror dirs');

    // --- Concurrent MOVE: one winner, one consistent loser. ---
    const [m1, m2] = await Promise.all([
      wd('phase23-src', { method: 'MOVE', headers: { Destination: `${base}/webdav/phase23-dest/winner-a`, Overwrite: 'F' } }),
      wd('phase23-src', { method: 'MOVE', headers: { Destination: `${base}/webdav/phase23-dest/winner-b`, Overwrite: 'F' } })
    ]);
    const statuses = [m1.status, m2.status].sort();
    await Promise.all([m1.text(), m2.text()]);
    assert.equal(statuses.filter(s => s >= 200 && s < 300).length, 1, `expected one successful MOVE, got ${statuses}`);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM folders WHERE name LIKE ?').get('winner-%').c, 1, 'exactly one destination folder row');
    pass('concurrent MOVE yields one winner and consistent DB/disk state');

    db.close();
  } finally {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
  }
  await pause(100);
  try { fs.chmodSync(TMP, 0o700); require('node:child_process').execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} Phase 2/3 behavioural closure checks passed.`);
  process.exit(0);
})().catch(error => { console.error('FAIL ' + (error.stack || error.message)); process.exit(1); });
