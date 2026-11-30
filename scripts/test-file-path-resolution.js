#!/usr/bin/env node
process.env.DUMPBOX_TEST_FIXTURE = '1';
'use strict';

// Regression suite for the shared managed-file path resolver.
// Covers root, moved/copied, nested, renamed, trashed/restored files plus
// cross-user rejection and invalid/escaping path rejection.

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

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
    if (cookies.size) h.Cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(method)) h.Origin = base.replace(/\/$/, '');
    let payload = body;
    if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const res = await fetch(u, { method, headers: h, body: payload, redirect: 'manual' });
    for (const rawCookie of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [pair] = rawCookie.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
    const text = await res.text();
    return { status: res.status, body: raw ? text : (text ? JSON.parse(text) : null), headers: res.headers };
  }
  return Object.freeze({ request });
}

function boot() {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-pathfix-'));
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
          .then(r => { if (r.ok) resolve({ child, dir, port }); else setTimeout(wait, 150); })
          .catch(() => setTimeout(wait, 150));
      };
      wait();
    }).catch(reject);
  });
}

async function stop(instance) {
  if (!instance) return;
  try { instance.child.kill('SIGTERM'); } catch {}
  await new Promise(resolve => {
    const timer = setTimeout(() => { try { instance.child.kill('SIGKILL'); } catch {} resolve(); }, 5000);
    instance.child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  const unlock = p => {
    try { fs.chmodSync(p, 0o700); } catch {}
    try {
      for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
        if (entry.isDirectory()) unlock(path.join(p, entry.name));
      }
    } catch {}
  };
  unlock(instance.dir);
  fs.rmSync(instance.dir, { recursive: true, force: true });
}

async function upload(client, name, content) {
  const form = new FormData();
  form.append('files', new Blob([content]), name);
  const res = await client.request('POST', '/api/upload', { body: form });
  assert.ok([200, 201].includes(res.status), `upload ${res.status}: ${JSON.stringify(res.body)}`);
  const id = Number(res.body?.ids?.[0]);
  assert.ok(Number.isSafeInteger(id) && id > 0, `upload returned no id: ${JSON.stringify(res.body)}`);
  return id;
}

async function download(client, id) {
  const res = await client.request('GET', `/api/v1/files/${id}/content`, { raw: true });
  return res;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function assertDownloadMatches(res, expectedText, label) {
  assert.equal(res.status, 200, `${label} status ${res.status}: ${res.body.slice(0, 200)}`);
  assert.equal(sha256(res.body), sha256(expectedText), `${label} SHA-256 mismatch`);
}

async function createFolder(client, name, parent = '') {
  const res = await client.request('POST', '/api/folders', { body: { name, parent } });
  assert.ok([200, 201].includes(res.status), `folder ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.id ?? res.body.folder?.id;
}

async function move(client, id, folder) {
  const res = await client.request('POST', `/api/v1/files/${id}/move`, { body: { folder } });
  assert.equal(res.status, 200, `move ${res.status}: ${JSON.stringify(res.body)}`);
}

async function copy(client, id, folder) {
  const res = await client.request('POST', `/api/v1/files/${id}/copy`, { body: { folder } });
  assert.equal(res.status, 201, `copy ${res.status}: ${JSON.stringify(res.body)}`);
  return Number(res.body.data.id);
}

function unitChecks() {
  const ownership = require('../backend/core/storage-ownership');
  const { createManagedFileStore } = require('../backend/core/managed-file-store');
  const invalid = ['../evil', 'a/../b', '/abs', 'a//b', 'a\\..\\b'];
  for (const folder of invalid) {
    assert.throws(() => ownership.validateLogicalFolder(folder), /Invalid folder path/, `folder ${folder} should be rejected`);
    assert.throws(() => ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder }, 'active'),
      /Invalid folder path/, `escaping row folder ${folder} should be rejected`);
  }
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: '' }, 'active'), 'u1/FILES/x');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: 'Clients/Acme' }, 'active'), 'u1/FILES/Clients/Acme/x');
  assert.throws(() => ownership.assertOwnedRowComplete({ user_id: 1, stored_name: 'x', storage_root: 'subtree' }, 'active'),
    /missing its folder/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-pathfix-unit-'));
  try {
    const active = path.join(dir, 'active');
    const trash = path.join(dir, 'trash');
    fs.mkdirSync(path.join(active, 'u1', 'FILES'), { recursive: true });
    fs.mkdirSync(trash, { recursive: true });
    fs.symlinkSync(os.tmpdir(), path.join(active, 'u1', 'FILES', 'escape'));
    const store = createManagedFileStore({ activeRoot: active, trashRoot: trash });
    assert.throws(() => store.createReadStreamOwned({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: 'escape' }),
      error => error.status === 403 && /Symbolic links/.test(error.message), 'symlink escape must be rejected');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS resolver unit checks');
}

async function run() {
  let instance = null;
  let failures = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name}: ${error.message}`); }
  };

  unitChecks();

  try {
    instance = await boot();
    const base = `http://127.0.0.1:${instance.port}`;
    const alice = makeClient(base);
    const bob = makeClient(base);

    const setup = await alice.request('POST', '/api/setup', { body: { username: 'admin', password: 'Admin!2345' }, origin: false });
    assert.equal(setup.status, 200);
    const createBob = await alice.request('POST', '/api/admin/users', { body: { username: 'bob', password: 'User!2345' } });
    assert.ok([200, 201].includes(createBob.status));
    const login = await alice.request('POST', '/api/v1/auth/login', { body: { username: 'admin', password: 'Admin!2345' } });
    assert.equal(login.status, 200);
    const bobLogin = await bob.request('POST', '/api/v1/auth/login', { body: { username: 'bob', password: 'User!2345' } });
    assert.equal(bobLogin.status, 200);

    await check('session endpoint sends no-store', async () => {
      const res = await alice.request('GET', '/api/session');
      assert.equal(res.status, 200);
      assert.match(String(res.headers.get('cache-control') || ''), /no-store/);
    });

    await check('invalid upload folder rejected with 400', async () => {
      const form = new FormData();
      form.append('files', new Blob(['x']), 'x.txt');
      form.append('folder', '../../outside');
      const res = await alice.request('POST', '/api/upload', { body: form });
      assert.equal(res.status, 400, `status ${res.status}: ${JSON.stringify(res.body)}`);
      assert.match(res.body?.error || '', /Invalid folder path/);
    });

    const rootId = await upload(alice, 'root-original.txt', 'root content');
    const outer = await createFolder(alice, 'Outer');
    const inner = await createFolder(alice, 'Inner', 'Outer');

    await check('root-level download unchanged', async () => {
      const res = await download(alice, rootId);
      assertDownloadMatches(res, 'root content', 'root-level download');
    });

    let movedId;
    await check('download immediately after moving into a folder', async () => {
      movedId = await upload(alice, 'move-original.txt', 'move content');
      await move(alice, movedId, 'Outer');
      const res = await download(alice, movedId);
      assertDownloadMatches(res, 'move content', 'download after move');
    });

    await check('download immediately after copying into a folder', async () => {
      const copyId = await copy(alice, movedId, 'Outer');
      const res = await download(alice, copyId);
      assertDownloadMatches(res, 'move content', 'download after copy');
    });

    await check('nested folder move and download', async () => {
      const id = await upload(alice, 'nested-file.txt', 'nested content');
      await move(alice, id, 'Outer/Inner');
      const res = await download(alice, id);
      assertDownloadMatches(res, 'nested content', 'nested folder download');
    });

    await check('rename parent folder and download child', async () => {
      await alice.request('POST', `/api/v1/folders/${outer}/rename`, { body: { name: 'Renamed' } });
      const res = await download(alice, movedId);
      assertDownloadMatches(res, 'move content', 'download after parent rename');
      await alice.request('POST', `/api/v1/folders/${outer}/rename`, { body: { name: 'Outer' } });
    });

    await check('trash and restore nested file then download', async () => {
      const id = await upload(alice, 'trash-nested.txt', 'trash content');
      await move(alice, id, 'Outer/Inner');
      const trashed = await alice.request('POST', `/api/v1/files/${id}/trash`);
      assert.equal(trashed.status, 200, `trash ${trashed.status}: ${JSON.stringify(trashed.body)}`);
      const restored = await alice.request('POST', `/api/v1/trash/${id}/restore`);
      assert.equal(restored.status, 200, `restore ${restored.status}: ${JSON.stringify(restored.body)}`);
      const res = await download(alice, id);
      assertDownloadMatches(res, 'trash content', 'download after trash/restore');
    });

    await check('cross-user content access rejected', async () => {
      const res = await download(bob, movedId);
      assert.equal(res.status, 404);
    });
  } catch (error) {
    failures++;
    console.error(`FAIL suite setup: ${error.stack || error.message}`);
  } finally {
    await stop(instance);
  }

  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('All file path resolution checks passed');
  }
}

run();
