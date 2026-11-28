#!/usr/bin/env node
/* Phase 4 behavioural checks: WebDAV MOVE must never succeed after a failed filesystem rename. */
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
const { relPathForRow } = require('../backend/core/storage-ownership');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'phase4-move-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
const FLAG = path.join(TMP, 'rename-fail');
const HOOK = path.join(TMP, 'rename-hook.js');
fs.writeFileSync(HOOK, `'use strict';
const fs = require('node:fs');
const original = fs.renameSync;
fs.renameSync = function (from, to) {
  const flag = process.env.DUMPBOX_TEST_RENAME_FAIL_FLAG;
  const match = process.env.DUMPBOX_TEST_RENAME_FAIL_MATCH;
  if (flag && match && fs.existsSync(flag) && String(to).includes(match)) {
    const error = new Error('injected filesystem rename failure');
    error.code = 'EIO';
    throw error;
  }
  return original.apply(this, arguments);
};
`);
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });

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
      DUMPBOX_TEST_RENAME_FAIL_FLAG: FLAG, DUMPBOX_TEST_RENAME_FAIL_MATCH: '/dest' }
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  try {
    for (let i = 0; i < 120 && !childExited; i++) {
      try { if ((await fetch(base + '/api/session')).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    const setup = await call(base, '/api/setup', { method: 'POST', json: { username: 'phase4move', password: 'pw-phase4-move' } });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const cookie = setup.cookie;
    const db = new Database(path.join(DATA, 'dumpbox.db'));

    const createFolder = async name => {
      const r = await call(base, '/api/folders', { method: 'POST', cookie, json: { name, parent: '' } });
      assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    };
    await createFolder('dest');
    await createFolder('src');

    const upload = async name => {
      const form = new FormData();
      form.append('files', new Blob([`content of ${name}`], { type: 'text/plain' }), name);
      const r = await call(base, '/api/v1/files', { method: 'POST', cookie, body: form });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    };
    await upload('move-file.txt');
    await upload('overwritten.txt');
    await upload('inside.txt');

    const cred = await call(base, '/api/v1/webdav/credentials', { method: 'POST', cookie, json: { label: 'phase4-move' } });
    assert.equal(cred.status, 201, JSON.stringify(cred.body));
    const payload = cred.body.data || cred.body;
    const auth = 'Basic ' + Buffer.from(`${payload.username}:${payload.token}`).toString('base64');
    const wd = (target, options = {}) => fetch(`${base}/webdav/${target}`, {
      ...options, headers: { authorization: auth, ...(options.headers || {}) }, redirect: 'manual'
    });

    // ---- file MOVE ----
    let fileRow = db.prepare("SELECT * FROM files WHERE original_name='move-file.txt'").get();
    assert.equal(fileRow.folder, '');
    assert.ok(fs.existsSync(physical(fileRow)), 'source file exists before MOVE');

    fs.writeFileSync(FLAG, '1');
    let res = await wd('move-file.txt', { method: 'MOVE', headers: { Destination: `${base}/webdav/dest/move-file.txt`, Overwrite: 'F' } });
    assert.notEqual(res.status, 200, 'injected rename failure must not produce 200');
    assert.ok(res.status >= 500, `injected rename failure should be 5xx, got ${res.status}`);
    let after = db.prepare('SELECT folder,original_name FROM files WHERE id=?').get(fileRow.id);
    assert.deepEqual(after, { folder: '', original_name: 'move-file.txt' }, 'DB row restored after failed file MOVE');
    assert.ok(!db.prepare("SELECT 1 FROM files WHERE folder='dest' AND original_name='move-file.txt'").get(), 'no false destination row');
    assert.ok(fs.existsSync(physical(fileRow)), 'source file remains on disk');
    pass('failed file MOVE returns an error and leaves DB and disk consistent');

    fs.rmSync(FLAG);
    res = await wd('move-file.txt', { method: 'MOVE', headers: { Destination: `${base}/webdav/dest/move-file.txt`, Overwrite: 'F' } });
    assert.ok([201, 204].includes(res.status), `recovered file MOVE status ${res.status}`);
    fileRow = db.prepare("SELECT * FROM files WHERE original_name='move-file.txt'").get();
    assert.equal(fileRow.folder, 'dest');
    assert.ok(fs.existsSync(physical(fileRow)), 'destination file exists after recovered MOVE');
    pass('successful file MOVE still works after failure injection is removed');

    // destination conflict / overwrite semantics remain intact
    const inside = db.prepare("SELECT * FROM files WHERE original_name='inside.txt'").get();
    const insideOldPhysical = physical(inside);
    db.prepare("UPDATE files SET folder='dest' WHERE id=?").run(inside.id);
    const insideNewPhysical = physical(db.prepare('SELECT * FROM files WHERE id=?').get(inside.id));
    fs.mkdirSync(path.dirname(insideNewPhysical), { recursive: true });
    fs.renameSync(insideOldPhysical, insideNewPhysical);
    const overwriteRow = db.prepare("SELECT * FROM files WHERE original_name='overwritten.txt'").get();
    res = await wd('overwritten.txt', { method: 'MOVE', headers: { Destination: `${base}/webdav/dest/inside.txt`, Overwrite: 'T' } });
    assert.ok([201, 204].includes(res.status), `overwrite MOVE status ${res.status}`);
    const overwritten = db.prepare("SELECT folder,original_name,trashed_at FROM files WHERE id=?").get(overwriteRow.id);
    assert.equal(overwritten.folder, 'dest');
    assert.equal(overwritten.original_name, 'inside.txt');
    assert.ok(!db.prepare("SELECT 1 FROM files WHERE id=? AND trashed_at IS NULL").get(inside.id), 'previous destination was trashed');
    pass('MOVE overwrite semantics remain correct');

    // ---- folder MOVE ----
    const inner = db.prepare("SELECT * FROM files WHERE id=?").get(db.prepare("SELECT id FROM files WHERE original_name='inside.txt'").get().id);
    db.prepare("UPDATE files SET folder='src' WHERE id=?").run(inner.id);
    const { execFileSync } = require('node:child_process');
    execFileSync('chmod', ['-R', 'u+rwX', STORAGE]);
    fs.mkdirSync(path.join(STORAGE, 'active', 'u1', 'src'), { recursive: true });
    const renamedPhysical = physical({ ...inner, folder: 'src' });
    fs.renameSync(physical(inner), renamedPhysical);

    fs.writeFileSync(FLAG, '1');
    res = await wd('src', { method: 'MOVE', headers: { Destination: `${base}/webdav/dest-moved`, Overwrite: 'F' } });
    assert.notEqual(res.status, 200, 'injected folder rename failure must not produce 200');
    assert.ok(res.status >= 500, `folder MOVE failure status ${res.status}`);
    assert.ok(db.prepare("SELECT 1 FROM folders WHERE user_id=1 AND path='src'").get(), 'source folder row restored');
    assert.ok(!db.prepare("SELECT 1 FROM folders WHERE user_id=1 AND path='dest-moved'").get(), 'no false destination folder row');
    assert.equal(db.prepare('SELECT folder FROM files WHERE id=?').get(inner.id).folder, 'src', 'child file row restored');
    assert.ok(fs.existsSync(renamedPhysical), 'source folder still on disk');
    pass('failed folder MOVE returns an error and leaves DB and disk consistent');

    fs.rmSync(FLAG);
    res = await wd('src', { method: 'MOVE', headers: { Destination: `${base}/webdav/dest-moved`, Overwrite: 'F' } });
    assert.ok([201, 204].includes(res.status), `recovered folder MOVE status ${res.status}`);
    assert.ok(db.prepare("SELECT 1 FROM folders WHERE user_id=1 AND path='dest-moved'").get(), 'destination folder row after recovery');
    assert.equal(db.prepare('SELECT folder FROM files WHERE id=?').get(inner.id).folder, 'dest-moved', 'child file row after recovery');
    pass('successful folder MOVE still works after failure injection is removed');

    console.log(`\n${passed} Phase 4 WebDAV MOVE failure checks passed.`);
    process.exit(0);
  } finally {
    if (!childExited) { child.kill('SIGTERM'); await new Promise(r => { child.once('exit', r); setTimeout(r, 3000); }); }
    if (fs.existsSync(FLAG)) fs.rmSync(FLAG);
    try { const { execFileSync } = require('node:child_process'); execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
    fs.rmSync(TMP, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
