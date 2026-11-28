#!/usr/bin/env node
process.env.DUMPBOX_TEST_FIXTURE = '1';
// Permission/ACL consistency + v1 parity boundary regression suite.
// Proves cross-user isolation, privilege/status revocation, public-share and
// room boundaries. ACL decision (P2): owner-scoped access is the product model;
// per-folder sharing among accounts is explicitly out of scope — these checks
// pin the enforced isolation so it cannot regress silently.
// Drop-Room scoping, WebDAV boundary behavior, and v1 vs legacy equivalence
// on a disposable loopback instance.
'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Blob } = require('node:buffer');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'backend/server.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function makeClient(base) {
  const cookies = new Map();
  async function request(method, url, { body, headers = {}, raw = false, origin = true } = {}) {
    const u = new URL(url, base);
    const h = { ...headers };
    if (cookies.size) {
      h.Cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    if (origin && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      h.Origin = base.replace(/\/$/, '');
    }
    let payload = body;
    if (body !== undefined && !(body instanceof FormData) && !(body instanceof Blob) && typeof body !== 'string') {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const res = await fetch(u, { method, headers: h, body: payload, redirect: 'manual' });
    const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    for (const rawCookie of setCookie) {
      const [pair] = rawCookie.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: raw ? text : (text ? JSON.parse(text) : null) };
  }
  return Object.freeze({ request, cookies });
}

function boot() {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-acl-'));
    const dataDir = path.join(dir, 'data');
    const storageDir = path.join(dir, 'storage');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });
    freePort().then(port => {
      const child = childProcess.spawn(process.execPath, [SERVER], {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          PORT: String(port),
          HOST: '127.0.0.1',
          DUMPBOX_DATA_DIR: dataDir,
          DUMPBOX_STORAGE_DIR: storageDir,
          DUMPBOX_SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
          SYSTEMD_UNIT: 'dumpbox-test.service',
          PATH: process.env.PATH
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      const deadline = Date.now() + 30000;
      const wait = () => {
        if (Date.now() > deadline) return reject(new Error(`backend boot timeout\n${stderr.slice(-2000)}`));
        fetch(`http://127.0.0.1:${port}/api/v1/session`)
          .then(r => { if (r.ok) resolve({ child, dir, port, dataDir, storageDir }); else setTimeout(wait, 150); })
          .catch(() => setTimeout(wait, 150));
      };
      wait();
    }).catch(reject);
  });
}

async function stop(instance) {
  if (!instance) return;
  const { child, dir } = instance;
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  await new Promise(resolve => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 5000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
  });
  const unlock = p => {
    try { fs.chmodSync(p, 0o700); } catch { /* ignore */ }
    try {
      for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
        if (entry.isDirectory()) unlock(path.join(p, entry.name));
      }
    } catch { /* ignore */ }
  };
  unlock(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function setupAdmin(client) {
  const res = await client.request('POST', '/api/setup', { body: { username: 'admin', password: 'Admin!2345' }, origin: false });
  assert.equal(res.status, 200);
}

async function createUser(client, username, password = 'User!2345') {
  const res = await client.request('POST', '/api/admin/users', { body: { username, password } });
  assert.ok([200, 201].includes(res.status));
}

async function loginUser(client, username, password = 'User!2345') {
  const res = await client.request('POST', '/api/v1/auth/login', { body: { username, password } });
  assert.equal(res.status, 200);
}

async function uploadFile(client, name, content, folder = '') {
  const form = new FormData();
  form.append('files', new Blob([content]), name);
  if (folder) form.append('folder', folder);
  const res = await client.request('POST', '/api/upload', { body: form, headers: {} });
  assert.ok([200, 201].includes(res.status), `upload status ${res.status}: ${JSON.stringify(res.body).slice(0,200)}`);
  assert.ok(Array.isArray(res.body?.ids) && res.body.ids.length >= 1, `upload returned no ids: ${JSON.stringify(res.body).slice(0,200)}`);
  const expected = name.split('/').filter(Boolean).pop() || name;
  const list = await client.request('GET', '/api/files?limit=200');
  assert.equal(list.status, 200, `list status ${list.status}: ${JSON.stringify(list.body).slice(0,300)}`);
  const rawList = list.body;
  const files = Array.isArray(rawList) ? rawList : (rawList.files || rawList.data?.files || []);
  const match = files.filter(f => (f.original_name || f.name) === expected);
  assert.equal(match.length, 1, `expected one uploaded file named ${expected}, got ${JSON.stringify(files.map(f => f.original_name || f.name))}`);
  const row = match[0];
  return { id: row.id ?? row.fid, original_name: row.original_name ?? row.name };
}

async function run() {
  let instance = null;
  let faults = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`PASS ${name}`); }
    catch (error) { faults++; console.error(`FAIL ${name}: ${error.message}`); }
  };

  try {
    instance = await boot();
    const { port } = instance;
    const base = `http://127.0.0.1:${port}`;
    const adminClient = makeClient(base);
    const alice = makeClient(base);
    const bob = makeClient(base);
    const anon = makeClient(base);

    await setupAdmin(adminClient);
    await createUser(adminClient, 'alice');
    await createUser(adminClient, 'bob');
    await loginUser(alice, 'alice');
    await loginUser(bob, 'bob');

    const aFile = await uploadFile(alice, 'alice-private.txt', 'alice secret');
    const bFile = await uploadFile(bob, 'bob-private.txt', 'bob secret');
    const aFolder = await (async () => {
      const res = await alice.request('POST', '/api/folders', { body: { name: 'AOnly' } });
      assert.ok([201, 200].includes(res.status));
      return res.body.id ?? res.body.folder?.id;
    })();

    // 1. Cross-user file isolation (legacy paths)
    await check('B cannot list A files', async () => {
      const res = await bob.request('GET', `/api/files?limit=200`);
      assert.equal(res.status, 200);
      const names = (res.body.files || res.body.items || []).map(f => f.original_name || f.name);
      assert.ok(!names.includes('alice-private.txt'));
    });
    await check('B cannot read A file content', async () => {
      const res = await bob.request('GET', `/api/files/${aFile.id}/download`);
      assert.equal(res.status, 404);
    });
    await check('B cannot preview A file', async () => {
      const res = await bob.request('GET', `/api/files/${aFile.id}/preview`);
      assert.equal(res.status, 404);
    });
    await check('B cannot rename A file', async () => {
      const res = await bob.request('POST', `/api/files/${aFile.id}/rename`, { body: { name: 'hijacked.txt' } });
      assert.equal(res.status, 404);
    });
    await check('B cannot move A file', async () => {
      const res = await bob.request('POST', `/api/files/${aFile.id}/move`, { body: { folder: 'AOnly' } });
      assert.equal(res.status, 404);
    });
    await check('B cannot copy A file', async () => {
      const res = await bob.request('POST', `/api/files/${aFile.id}/copy`);
      assert.equal(res.status, 404);
    });
    await check('B cannot trash A file', async () => {
      const res = await bob.request('POST', `/api/files/${aFile.id}/trash`);
      assert.equal(res.status, 404);
    });
    await check('B cannot restore A file', async () => {
      const res = await bob.request('POST', `/api/files/${aFile.id}/restore`);
      assert.equal(res.status, 404);
    });
    await check('B cannot permanently delete A file', async () => {
      const res = await bob.request('DELETE', `/api/files/${aFile.id}`);
      assert.equal(res.status, 404);
    });
    await check('B cannot share A file', async () => {
      const res = await bob.request('POST', '/api/shares', { body: { fileId: aFile.id } });
      assert.equal(res.status, 404);
    });
    await check('B move into A-only folder rejected', async () => {
      const res = await bob.request('POST', `/api/files/${bFile.id}/move`, { body: { folder: 'AOnly' } });
      assert.equal(res.status, 404);
    });
    await check('B cannot revoke A share', async () => {
      const created = await alice.request('POST', '/api/v1/shares', { body: { fileId: aFile.id, expiresIn: 3600 } });
      assert.equal(created.status, 201);
      const token = created.body.data.token;
      const res = await bob.request('DELETE', `/api/v1/shares/${token}`);
      assert.equal(res.status, 404);
    });

    // 2. Privilege / status revocation
    await check('anonymous cannot list files', async () => {
      const res = await anon.request('GET', '/api/files');
      assert.equal(res.status, 401);
    });
    await check('non-admin cannot reach admin overview', async () => {
      const res = await alice.request('GET', '/api/admin/overview');
      assert.equal(res.status, 403);
    });
    await check('disabled user session denied', async () => {
      const res = await adminClient.request('PATCH', `/api/admin/users/2`, { body: { enabled: false } });
      assert.equal(res.status, 200);
      const blocked = await alice.request('GET', '/api/files');
      assert.equal(blocked.status, 401);
      await adminClient.request('PATCH', `/api/admin/users/2`, { body: { enabled: true } });
      await loginUser(alice, 'alice');
    });
    await check('revoked session denied', async () => {
      const sessions = await alice.request('GET', '/api/v1/sessions');
      assert.equal(sessions.status, 200);
      const sid = sessions.body.data[0].id;
      const revoked = await alice.request('DELETE', `/api/v1/sessions/${sid}`);
      assert.equal(revoked.status, 200);
      const denied = await alice.request('GET', '/api/files');
      assert.equal(denied.status, 401);
      await loginUser(alice, 'alice');
    });

    // 3. Public share scoping
    await check('shared token can only download shared file', async () => {
      const created = await alice.request('POST', '/api/v1/shares', { body: { fileId: aFile.id, expiresIn: 3600 } });
      const token = created.body.data.token;
      const dl = await anon.request('GET', `/api/public/share/${token}/download`, { raw: true });
      assert.equal(dl.status, 200);
      assert.equal(dl.body, 'alice secret');
      const other = await anon.request('GET', `/api/public/share/${token}/../..`);
      assert.ok([400, 404].includes(other.status));
    });

    // 4. Drop Room scoping
    await check('room exposes only room files', async () => {
      const room = await alice.request('POST', '/api/v1/rooms', { body: { hours: 1 } });
      assert.equal(room.status, 201);
      const code = room.body.data.code;
      const view = await bob.request('GET', `/api/v1/rooms/${code}`);
      assert.equal(view.status, 200);
      assert.equal(view.body.data.files.length, 0);
      const upload = await bob.request('POST', `/api/v1/rooms/${code}/upload`, { body: (() => {
        const form = new FormData();
        form.append('files', new Blob(['room content']), 'room.txt');
        return form;
      })(), headers: {} });
      assert.ok([200, 201].includes(upload.status), `room upload status ${upload.status}`);
      const view2 = await bob.request('GET', `/api/v1/rooms/${code}`);
      assert.equal(view2.status, 200);
      assert.equal(view2.body.data.files.length, 1);
      const bobPrivate = await bob.request('GET', '/api/files');
      const own = (bobPrivate.body.files || []).filter(f => f.original_name === 'room.txt');
      assert.equal(own.length, 0); // room files never enter owner account
      const nonOwnerDelete = await anon.request('DELETE', `/api/v1/rooms/${code}/files/${view2.body.data.files[0].id}`);
      assert.ok([401, 403, 404].includes(nonOwnerDelete.status), `non-owner room delete status ${nonOwnerDelete.status}`);

      // A native (bearer) client must still be recognised as the owner on the
      // public room lookup. Guests must never receive the owner flag.
      const native = await anon.request('POST', '/api/v1/native/login', {
        body: { username: 'alice', password: 'User!2345', deviceName: 'acl-native' }
      });
      assert.equal(native.status, 200, `native login status ${native.status}`);
      const nativeView = await anon.request('GET', `/api/rooms/${code}`, {
        headers: { Authorization: `Bearer ${native.body.data.accessToken}` }
      });
      assert.equal(nativeView.status, 200);
      assert.equal(nativeView.body.owner, true, 'native bearer must keep owner flag');
      const guestView = await anon.request('GET', `/api/rooms/${code}`);
      assert.equal(guestView.body.owner, false, 'guest must not receive owner flag');
    });

    // 5. WebDAV boundary
    await check('webdav creds scoped to own user', async () => {
      const credA = await alice.request('POST', '/api/v1/webdav/credentials', { body: { label: 'acl' } });
      assert.equal(credA.status, 201);
      const credB = await bob.request('POST', '/api/v1/webdav/credentials', { body: { label: 'acl' } });
      assert.equal(credB.status, 201);
      const { username: userA, token: tokenA } = credA.body.data;
      const { username: userB, token: tokenB } = credB.body.data;
      const basicA = 'Basic ' + Buffer.from(`${userA}:${tokenA}`).toString('base64');
      const basicB = 'Basic ' + Buffer.from(`${userB}:${tokenB}`).toString('base64');
      const rootA = await fetch(`${base}/webdav/`, { headers: { Authorization: basicA } });
      assert.ok([200, 207].includes(rootA.status), `webdav root A status ${rootA.status}`);
      const rootAtext = await rootA.text();
      const rootB = await fetch(`${base}/webdav/`, { headers: { Authorization: basicB } });
      const rootBtext = await rootB.text();
      assert.ok(!rootAtext.includes('bob-private.txt'));
      assert.ok(!rootBtext.includes('alice-private.txt'));
      // traversal/mkcol sanity
      const mkcolBad = await fetch(`${base}/webdav/..`, { method: 'MKCOL', headers: { Authorization: basicA } });
      assert.ok([400, 404, 409].includes(mkcolBad.status));
    });

    // 6. Traversal / symlink path safety
    await check('traversal upload name sanitized', async () => {
      const evil = await uploadFile(alice, '../../escape.txt', 'escape');
      assert.equal(evil.original_name, 'escape.txt'); // server sanitizes to basename
      const listRes = await alice.request('GET', '/api/files?limit=200');
      const names = (Array.isArray(listRes.body) ? listRes.body : listRes.body.files || []).map(f => f.original_name || f.name);
      assert.ok(names.includes('escape.txt'));
      assert.ok(!fs.existsSync(path.join(instance.storageDir, '..', 'escape.txt')));
    });

    // 7. v1 vs legacy parity spot checks
    await check('v1/legacy unauthorized parity', async () => {
      const a = await anon.request('GET', '/api/v1/files');
      const b = await anon.request('GET', '/api/files');
      assert.equal(a.status, b.status);
      assert.equal(a.status, 401);
    });
    await check('v1/legacy admin parity', async () => {
      const a = await alice.request('GET', '/api/v1/admin/overview');
      const b = await alice.request('GET', '/api/admin/overview');
      assert.equal(a.status, b.status);
      assert.equal(a.status, 403);
    });
    await check('v1/legacy download parity', async () => {
      const a = await alice.request('GET', `/api/v1/files/${aFile.id}/content`, { raw: true });
      const b = await alice.request('GET', `/api/files/${aFile.id}/download`, { raw: true });
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal(a.body, b.body);
    });
  } finally {
    await stop(instance);
  }

  if (faults) { console.error(`${faults} permission/ACL checks failed`); process.exit(1); }
  console.log('Permission/ACL boundary checks passed.');
}

run().catch(error => { console.error(error); process.exit(1); });
