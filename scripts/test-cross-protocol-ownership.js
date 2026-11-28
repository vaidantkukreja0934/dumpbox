'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// Phase 2 §6: cross-protocol storage ownership. Verifies that the same
// underlying file is consistently represented through web uploads, WebDAV,
// and reconciler adoption (SMB-host writes), with identity preservation,
// quota accounting, and consistent deletion.
//
// Disposable backend on an ephemeral port; never touches production.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');

const SERVER = path.join(__dirname, '..', 'backend', 'server.js');

function freePort() {
  const net = require('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

async function waitFor(base, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`${base}/api/v1/session`);
      if (res.status === 200) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

function makeClient(base) {
  let cookie = '';
  const request = async (pathname, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.cookie = cookie;
    const method = (options.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      headers.origin = base; // same-origin mutations require an Origin header
    }
    const res = await fetch(base + pathname, { ...options, headers, redirect: 'manual' });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return res;
  };
  return { request, getCookie: () => cookie };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-crossproto-'));
  const dataDir = path.join(root, 'data');
  const storageDir = path.join(root, 'storage');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: dataDir,
      DUMPBOX_STORAGE_DIR: storageDir,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.resume();
  child.stderr.resume();

  let db;
  let activeRoot = null;
  try {
    assert.ok(await waitFor(base), 'disposable backend did not become ready');
    const client = makeClient(base);

    const setup = await client.request('/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'OwnerPass123!' }),
    });
    assert.equal(setup.status, 200, `setup expected 200, got ${setup.status}`);
    const login = await client.request('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'OwnerPass123!' }),
    });
    assert.equal(login.status, 200, 'owner login expected 200');

    db = new Database(path.join(dataDir, 'dumpbox.db'));
    configureConnection(db);
    const ownerRow = db.prepare('SELECT id FROM users WHERE username=?').get('owner');
    assert.ok(ownerRow, 'owner row exists');
    const uid = ownerRow.id;

    // Upload a file through the web UI.
    const form = new FormData();
    form.append('files', new Blob(['web-content-1'], { type: 'text/plain' }), 'web.txt');
    const up = await client.request('/api/upload', { method: 'POST', body: form });
    assert.equal(up.status, 200, `web upload expected 200, got ${up.status}`);
    const upBody = await up.json();
    assert.ok(Array.isArray(upBody.ids) && upBody.ids.length === 1, 'upload returns ids array');

    // WebDAV credential for the same owner account.
    const cred = await client.request('/api/v1/webdav/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'crossproto' }),
    });
    assert.equal(cred.status, 201, 'credential create expected 201');
    const credBody = await cred.json();
    const payload = credBody.data || credBody;
    assert.ok(payload.token && payload.username, 'credential has token+username');
    const basic = 'Basic ' + Buffer.from(`${payload.username}:${payload.token}`).toString('base64');
    const wd = async (p, options = {}) => {
      const headers = { authorization: basic, ...(options.headers || {}) };
      return fetch(base + '/webdav' + p, { ...options, headers, redirect: 'manual' });
    };

    // 1. Web upload visible via WebDAV (PROPFIND + GET, same bytes).
    const propfind = await wd('/web.txt', { method: 'PROPFIND', headers: { depth: '0' } });
    assert.equal(propfind.status, 207, `PROPFIND web.txt expected 207, got ${propfind.status}`);
    const wdGet = await wd('/web.txt');
    assert.equal(wdGet.status, 200, 'GET web.txt expected 200');
    assert.equal(await wdGet.text(), 'web-content-1', 'WebDAV serves identical bytes');

    // 2. WebDAV PUT appears in the web file listing.
    const wdavFolder = `xproto-${Date.now()}`;
    const mkcol = await wd('/' + wdavFolder, { method: 'MKCOL' });
    assert.equal(mkcol.status, 201, `MKCOL expected 201, got ${mkcol.status}`);
    const put = await wd(`/${wdavFolder}/wv.txt`, { method: 'PUT', body: 'from webdav' });
    assert.ok([201, 204].includes(put.status), `PUT wv.txt expected 201/204, got ${put.status}`);
    const filesList = await client.request('/api/files');
    assert.equal(filesList.status, 200, 'file list expected 200');
    const names = (await filesList.json()).map(f => f.original_name);
    assert.ok(names.includes('wv.txt'), 'WebDAV-created file visible in web listing');

    // 3. MOVE rename preserves the row identity.
    const beforeMove = db.prepare('SELECT id,original_name,user_id FROM files WHERE original_name=? AND user_id=?').get('wv.txt', uid);
    assert.ok(beforeMove, 'wv.txt row exists for owner');
    assert.equal(beforeMove.user_id, uid, 'wv.txt owned by owner');
    const mv = await wd(`/${wdavFolder}/wv.txt`, { method: 'MOVE', headers: { destination: `/webdav/${wdavFolder}/wv-moved.txt` } });
    assert.ok([201, 204].includes(mv.status), `MOVE expected 201/204, got ${mv.status}`);
    const afterMove = db.prepare('SELECT id,original_name FROM files WHERE id=?').get(beforeMove.id);
    assert.equal(afterMove.original_name, 'wv-moved.txt', 'MOVE preserves row id and updates original name');

    // 4. COPY creates a distinct identity.
    const cp = await wd('/web.txt', { method: 'COPY', headers: { destination: `/webdav/${wdavFolder}/web-copy.txt` } });
    assert.ok([201, 204].includes(cp.status), `COPY expected 201/204, got ${cp.status}`);
    const copyRow = db.prepare('SELECT id,user_id FROM files WHERE original_name=? AND user_id=?').get('web-copy.txt', uid);
    assert.ok(copyRow && copyRow.id !== beforeMove.id, 'COPY creates a distinct file id');
    assert.equal(copyRow.user_id, uid, 'copy owned by owner');

    // 5. Delete via WebDAV moves the file to trash (soft delete): the row
    // survives for recovery, but it is absent from the active web listing.
    const del = await wd(`/${wdavFolder}/wv-moved.txt`, { method: 'DELETE' });
    assert.equal(del.status, 204, `DELETE expected 204, got ${del.status}`);
    const trashed = db.prepare('SELECT trashed_at FROM files WHERE id=?').get(beforeMove.id);
    assert.ok(trashed && trashed.trashed_at !== null, 'WebDAV delete moves file to trash (row recoverable)');
    const afterDel = await client.request('/api/files');
    const afterNames = (await afterDel.json()).map(f => f.original_name);
    assert.ok(!afterNames.includes('wv-moved.txt'), 'deleted file absent from active web listing');

    // 6. Quota enforced across protocols: shrink quota, WebDAV PUT must fail.
    db.prepare('UPDATE users SET quota_bytes=65536 WHERE id=?').run(uid);
    const bigPut = await wd(`/${wdavFolder}/too-big.bin`, { method: 'PUT', body: 'x'.repeat(200 * 1024) });
    assert.equal(bigPut.status, 413, `oversize WebDAV PUT expected 413, got ${bigPut.status}`);
    const unchanged = db.prepare('SELECT COUNT(*) c FROM files WHERE original_name=? AND user_id=?').get('too-big.bin', uid);
    assert.equal(unchanged.c, 0, 'oversize PUT left no row');
    db.prepare('UPDATE users SET quota_bytes=1073741824 WHERE id=?').run(uid);

    // 7. Reconciler adopts an external SMB-host write into the same store;
    // quota accounting stays single (no duplicate physical copies).
    activeRoot = fs.existsSync(path.join(storageDir, 'active'))
      ? path.join(storageDir, 'active') : storageDir;
    const u1 = path.join(activeRoot, `u${uid}`);
    fs.mkdirSync(u1, { recursive: true });
    fs.chmodSync(u1, 0o700); // unlock SMB root guard for root-entry simulation
    const extPath = path.join(u1, 'ext.bin');
    fs.writeFileSync(extPath, 'external-write');
    const PAST = new Date(Date.now() - 10000);
    fs.utimesSync(extPath, PAST, PAST);
    const auditStub = { record: () => {} };
    const { StorageReconciler } = require('../backend/core/storage-reconciler');
    const reconciler = new StorageReconciler({ db, audit: auditStub, activeRoot, intervalMs: 60e3 });
    const scan = await reconciler.scan();
    assert.ok(scan.registered.some(rel => rel.includes('ext.bin')), 'external file adopted by reconciler');
    const extRow = db.prepare('SELECT user_id,storage_root,folder FROM files WHERE original_name=? AND user_id=?').get('ext.bin', uid);
    assert.ok(extRow, 'external file row exists');
    assert.equal(extRow.user_id, uid, 'external file owned by subtree user');
    assert.equal(extRow.storage_root, 'subtree', 'external file subtree storage');
    const extList = await client.request('/api/files');
    const extNames = (await extList.json()).map(f => f.original_name);
    assert.ok(extNames.includes('ext.bin'), 'adopted file visible via web');
    reconciler.stop();

    const rowSum = db.prepare('SELECT COALESCE(SUM(size),0) s FROM files WHERE user_id=? AND trashed_at IS NULL').get(uid).s;
    const sumTree = dir => fs.readdirSync(dir, { withFileTypes: true }).reduce((acc, e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return acc + sumTree(p);
      if (e.isFile()) return acc + fs.statSync(p).size;
      return acc;
    }, 0);
    const diskSum = sumTree(u1);
    assert.equal(diskSum, rowSum, 'subtree physical bytes match metadata bytes (no duplicates)');

    console.log('Cross-protocol storage ownership tests passed: web↔WebDAV visibility, MOVE identity, COPY identity, DELETE consistency, quota enforcement, reconciler adoption, single accounting.');
  } finally {
    if (db) db.close();
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 500));
    if (child.exitCode === null) child.kill('SIGKILL');
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exit(1); });
