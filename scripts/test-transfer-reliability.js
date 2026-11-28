'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// Phase 2 §8: large-transfer reliability in an isolated environment.
// Covers small multipart uploads, resumable multi-part uploads with hash
// verification, duplicate-part idempotency, concurrent sessions, abort with
// cleanup, quota exhaustion, and download integrity. Bounded synthetic
// fixtures only; never consumes the real disk.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');

const SERVER = path.join(__dirname, '..', 'backend', 'server.js');
const PART = 8 * 1024 * 1024;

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
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.origin = base;
    const res = await fetch(base + pathname, { ...options, headers, redirect: 'manual' });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return res;
  };
  return { request };
}

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

function randomBytes(n) {
  const buf = Buffer.allocUnsafe(n);
  for (let pos = 0; pos < n; pos += 65536) {
    crypto.randomFillSync(buf, pos, Math.min(65536, n - pos));
  }
  return buf;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-transfer-'));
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
  try {
    assert.ok(await waitFor(base), 'disposable backend did not become ready');
    const client = makeClient(base);

    const setup = await client.request('/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'OwnerPass123!' }),
    });
    assert.equal(setup.status, 200, 'setup expected 200');
    await client.request('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'OwnerPass123!' }),
    });

    db = new Database(path.join(dataDir, 'dumpbox.db'));
    configureConnection(db);
    const uid = db.prepare('SELECT id FROM users WHERE username=?').get('owner').id;

    const activeRoot = fs.existsSync(path.join(storageDir, 'active'))
      ? path.join(storageDir, 'active') : storageDir;
    const stagingRoot = path.join(dataDir, 'upload-sessions');
    const pendingInActive = () => fs.readdirSync(activeRoot).filter(n => n.startsWith('.dumpbox-upload-pending-'));
    const sessionDirs = () => fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot) : [];

    // 1. Small multipart upload + download integrity.
    const small = randomBytes(4 * 1024);
    const smallForm = new FormData();
    smallForm.append('files', new Blob([small]), 'small.bin');
    const smallUp = await client.request('/api/upload', { method: 'POST', body: smallForm });
    assert.equal(smallUp.status, 200, 'small upload expected 200');
    const smallId = (await smallUp.json()).ids[0];
    const smallDl = await client.request(`/api/files/${smallId}/download`);
    assert.equal(smallDl.status, 200, 'small download expected 200');
    assert.equal(sha256(Buffer.from(await smallDl.arrayBuffer())), sha256(small), 'small download hash matches');

    // 2. Resumable 24 MiB upload (3 parts).
    const big = randomBytes(24 * 1024 * 1024);
    const bigHash = sha256(big);
    const bigStart = await client.request('/api/v1/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'big.bin', size: big.length }),
    });
    assert.equal(bigStart.status, 201, 'resumable start expected 201');
    const bigId = (await bigStart.json()).data.id;
    const putPart = async (id, n, buf) => {
      const res = await client.request(`/api/v1/uploads/${id}/parts/${n}`, { method: 'PUT', body: buf });
      assert.equal(res.status, 200, `part ${n} expected 200, got ${res.status}`);
      return res.json();
    };
    for (let n = 0; n < 3; n += 1) {
      const slice = big.subarray(n * PART, Math.min((n + 1) * PART, big.length));
      await putPart(bigId, n, slice);
    }
    // Duplicate part 0 is idempotent (no fourth part row).
    await putPart(bigId, 0, big.subarray(0, PART));
    const partRows = db.prepare('SELECT COUNT(*) n FROM upload_parts WHERE upload_id=?').get(bigId).n;
    assert.equal(partRows, 3, 'duplicate part did not create a fourth row');
    const completeBig = await client.request(`/api/v1/uploads/${bigId}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash: bigHash }),
    });
    assert.equal(completeBig.status, 200, `complete expected 200, got ${completeBig.status}`);
    const bigFile = (await completeBig.json()).data.file;
    assert.ok(bigFile && bigFile.id, 'complete returns file id');
    const bigDl = await client.request(`/api/files/${bigFile.id}/download`);
    assert.equal(bigDl.status, 200, 'big download expected 200');
    assert.equal(sha256(Buffer.from(await bigDl.arrayBuffer())), bigHash, 'big download hash matches source');

    // 3. Concurrent resumable sessions.
    const a = randomBytes(16 * 1024 * 1024);
    const b = randomBytes(16 * 1024 * 1024);
    const startSession = async name => {
      const res = await client.request('/api/v1/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, size: a.length }),
      });
      return (await res.json()).data.id;
    };
    const [idA, idB] = await Promise.all([startSession('a.bin'), startSession('b.bin')]);
    for (let n = 0; n < 2; n += 1) {
      await Promise.all([
        putPart(idA, n, a.subarray(n * PART, (n + 1) * PART)),
        putPart(idB, n, b.subarray(n * PART, (n + 1) * PART)),
      ]);
    }
    const [finA, finB] = await Promise.all([
      client.request(`/api/v1/uploads/${idA}/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash: sha256(a) }) }),
      client.request(`/api/v1/uploads/${idB}/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash: sha256(b) }) }),
    ]);
    assert.equal(finA.status, 200, 'concurrent A complete expected 200');
    assert.equal(finB.status, 200, 'concurrent B complete expected 200');

    // 4. Abort mid-transfer cleans session state and staged pending files.
    const abortStart = await client.request('/api/v1/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'abort.bin', size: 16 * 1024 * 1024 }),
    });
    const abortId = (await abortStart.json()).data.id;
    await putPart(abortId, 0, randomBytes(PART));
    const cancel = await client.request(`/api/v1/uploads/${abortId}`, { method: 'DELETE' });
    assert.equal(cancel.status, 200, 'cancel expected 200');
    const goneSession = db.prepare('SELECT COUNT(*) n FROM upload_sessions WHERE id=?').get(abortId).n;
    assert.equal(goneSession, 0, 'aborted session row removed');
    assert.equal(pendingInActive().length, 0, 'no pending assembly files left in ACTIVE');
    assert.ok(!sessionDirs().includes(abortId), 'aborted session directory removed');

    // 5. Quota exhaustion at session start is rejected.
    db.prepare('UPDATE users SET quota_bytes=98304 WHERE id=?').run(uid); // 96 KiB
    const overStart = await client.request('/api/v1/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'too-big.bin', size: 200 * 1024 }),
    });
    assert.equal(overStart.status, 413, `oversize session start expected 413, got ${overStart.status}`);
    db.prepare('UPDATE users SET quota_bytes=1073741824 WHERE id=?').run(uid);
    assert.equal(pendingInActive().length, 0, 'no pending assembly files after quota failure');
    assert.ok(!sessionDirs().includes('too-big.bin'), 'no session directory after quota failure');

    console.log('Large-transfer reliability tests passed: small upload+download hash, 24MiB resumable with duplicate-part idempotency + hash verify, concurrent sessions, abort cleanup, quota exhaustion rejection, no staged leftovers.');
  } finally {
    if (db) db.close();
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 500));
    if (child.exitCode === null) child.kill('SIGKILL');
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exit(1); });
