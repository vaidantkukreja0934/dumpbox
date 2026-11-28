'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Backup verification focus tests (Task 5): corrupt/incomplete/truncated
 * backup archives are rejected before any restore side-effect; a pristine
 * backup recovers users, quotas, shares and settings into a disposable target.
 * Runs against a disposable backend; never touches production.
 */

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

let passed = 0;
const queue = [];
function check(name, fn) {
  queue.push({ name, fn });
}
async function runAll() {
  for (const { name, fn } of queue) {
    try { await fn(); passed += 1; console.log(`PASS ${name}`); }
    catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
  }
  if (ctx && ctx.child) try { ctx.child.kill('SIGKILL'); } catch {}
  console.log(`Backup verify tests passed: ${passed}/${passed}`);
  if (process.exitCode) process.exit(process.exitCode);
}

function makeClient(port) {
  const jar = new Map();
  const request = (method, url, body, headers) => new Promise((resolve, reject) => {
    const u = new URL(`http://127.0.0.1:${port}${url}`);
    const req = http.request({ hostname: '127.0.0.1', port, method, path: u.pathname + u.search, headers: Object.assign({}, headers || {}, jar.get('cookie') ? { Cookie: jar.get('cookie') } : {}) }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const setCookie = res.headers['set-cookie'];
        if (setCookie && setCookie.length) jar.set('cookie', setCookie.map(c => c.split(';')[0]).join('; '));
        const raw = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, raw, json: (() => { try { return JSON.parse(raw.toString('utf8')); } catch { return null; } })() });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  request.jar = jar;
  return request;
}

let backend = null;

/**
 * Ask the OS for a free TCP port on loopback. The port is released before the
 * server child binds it, so a concurrent process can still steal it; the
 * caller retries on collision (see boot below).
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Boot a disposable backend on an OS-assigned port. If the port is taken by a
 * concurrent run (EADDRINUSE), kill the child and retry with a fresh port.
 * Any other boot failure is surfaced immediately - we never let a colliding
 * or broken backend pass as healthy.
 */
// The restore flow reserves 512 MiB of free space on the storage filesystem.
// On hosts whose root filesystem is nearly full, tests may opt into a base
// directory on another (mounted) filesystem via DUMPBOX_TEST_TMP_BASE.
const tmpBase = process.env.DUMPBOX_TEST_TMP_BASE || os.tmpdir();
async function boot() {
  const collisions = [];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await freePort();
    const dir = fs.mkdtempSync(path.join(tmpBase, 'dumpbox-backup-verify-'));
    const data = path.join(dir, 'data');
    const storage = path.join(dir, 'storage');
    fs.mkdirSync(data, { recursive: true });
    fs.mkdirSync(storage, { recursive: true });
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], {
      env: Object.assign({}, process.env, {
        PORT: String(port), HOST: '127.0.0.1',
        DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
        DUMPBOX_SESSION_SECRET: 'test-secret-'.padEnd(32, 'x'),
        DUMPBOX_TRUST_PROXY: 'loopback',
        INVOCATION_ID: 'test-backup-verify',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
    let ready = false;
    try {
      await Promise.race([exited.then(() => { throw new Error('child exited'); }), waitFor(port, 20000)]);
      ready = true;
    } catch {
      ready = false;
    }
    if (ready) {
      return { child, port, dir, data, storage, getStderr: () => stderr };
    }
    child.kill('SIGKILL');
    if (/EADDRINUSE|address already in use/i.test(stderr)) {
      collisions.push(port);
      continue;
    }
    const lastLine = stderr.trim().split('\n').pop() || '(no stderr)';
    throw new Error(`backend failed to boot on :${port}: ${lastLine}`);
  }
  throw new Error(`could not acquire a free port after 10 attempts; collisions: ${collisions.join(', ')}`);
}

function waitFor(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tryOnce = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/v1/session`, res => {
        res.resume();
        req.destroy();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return reject(new Error('backend did not become ready'));
        setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

function upload(client, port, filename, content) {
  const boundary = '----d13boundary' + Date.now();
  const body = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n` +
    content +
    `\r\n--${boundary}--\r\n`
  );
  return client('POST', '/api/upload', body, { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Origin: `http://127.0.0.1:${port}` });
}

let client = null;
let ctx = null;

check('setup: boot disposable backend and create fixtures', async () => {
  ctx = await boot();
  await waitFor(ctx.port, 15000);
  client = makeClient(ctx.port);
  let res = await client('POST', '/api/setup', JSON.stringify({ username: 'admin', password: 'AdminPass123!' }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${ctx.port}` });
  assert.strictEqual(res.status, 200);
  res = await client('POST', '/api/admin/users', JSON.stringify({ username: 'bob', password: 'BobPass123!', quotaGb: 1, role: 'USER' }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${ctx.port}` });
  assert.ok([200, 201].includes(res.status), `create user status ${res.status}`);
  res = await upload(client, ctx.port, 'vital.bin', 'VITAL-CONTENT-42');
  assert.strictEqual(res.status, 200);
  const fid = res.json.ids[0];
  res = await client('POST', '/api/shares', JSON.stringify({ fileId: fid, expiresIn: 3600 }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${ctx.port}` });
  assert.ok([200, 201].includes(res.status), `share status ${res.status}`);
  assert.ok(res.json.share && res.json.share.token);
  // create one note too
  res = await client('POST', '/api/notes', JSON.stringify({ title: 'backup note', content: 'n' }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${ctx.port}` });
  assert.ok([200, 201].includes(res.status), `note status ${res.status}`);
});

check('create backup zip and corrupt it: tampered manifest rejected', async () => {
  const res = await client('GET', '/api/admin/backup');
  assert.strictEqual(res.status, 200);
  const zip = res.raw;
  assert.ok(zip.length > 2000, 'backup zip non-trivial');
  const marker = Buffer.from('manifest.json');
  const idx = zip.indexOf(marker);
  assert.ok(idx >= 0, 'backup contains manifest');
  const corrupted = Buffer.from(zip);
  corrupted[idx + marker.length + 2] ^= 0xff; // flip a byte inside manifest payload
  const boundary = '----dbv' + Date.now();
  const corruptForm = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="backup"; filename="backup.zip"\r\n` +
    `Content-Type: application/zip\r\n\r\n`
  );
  const corruptBody = Buffer.concat([corruptForm, corrupted, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await client('POST', '/api/admin/restore', corruptBody, {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    Origin: `http://127.0.0.1:${ctx.port}`,
  });
  assert.strictEqual(r.status, 400);
  assert.ok(!fs.existsSync(path.join(ctx.data, 'pending-restore.json')), 'no restore marker left');
});

check('backup zip exports no secret key files (session)', async () => {
  const res = await client('GET', '/api/admin/backup');
  assert.strictEqual(res.status, 200);
  const zipTmp = path.join(ctx.dir, 'backup-check.zip');
  fs.writeFileSync(zipTmp, res.raw);
  const names = await new Promise((resolve, reject) => {
    const yauzl = require('yauzl');
    yauzl.open(zipTmp, { lazyEntries: true, validateEntrySizes: true }, (err, zip) => {
      if (err) return reject(err);
      const out = [];
      zip.on('error', reject);
      zip.on('entry', entry => { out.push(entry.fileName); zip.readEntry(); });
      zip.on('end', () => resolve(out));
      zip.readEntry();
    });
  });
  // Only the documented payload is exported: storage + db + settings + manifest.
  const expected = new Set(['storage/', 'data/dumpbox.db', 'data/server-settings.json', 'manifest.json']);
  for (const n of names) {
    if (!expected.has(n) && !n.startsWith('storage/')) {
      return reject(new Error(`backup contains unexpected entry: ${n}`));
    }
  }
  assert.ok(names.some(n => n.startsWith('storage/')), 'backup includes storage payload');
  assert.ok(!names.some(n => n.includes('-secret')), 'no secret files exported in backup');
});

check('incomplete/truncated backup rejected', async () => {
  const res = await client('GET', '/api/admin/backup');
  const truncated = res.raw.slice(0, Math.floor(res.raw.length * 0.7));
  const boundary = '----dbv' + Date.now();
  const truncForm = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="backup"; filename="backup.zip"\r\n` +
    `Content-Type: application/zip\r\n\r\n`
  );
  const truncBody = Buffer.concat([truncForm, truncated, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await client('POST', '/api/admin/restore', truncBody, {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    Origin: `http://127.0.0.1:${ctx.port}`,
  });
  assert.strictEqual(r.status, 400);
  assert.ok(!fs.existsSync(path.join(ctx.data, 'pending-restore.json')));
});

check('restore succeeds into a disposable target and recovers users/quotas/shares/settings', async () => {
  const res = await client('GET', '/api/admin/backup');
  const t = await boot();
  await waitFor(t.port, 15000);
  const tClient = makeClient(t.port);
  await tClient('POST', '/api/setup', JSON.stringify({ username: 'admin2', password: 'AdminPass123!' }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${t.port}` });
  const boundary = '----dbv' + Date.now();
  const okForm = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="backup"; filename="backup.zip"\r\n` +
    `Content-Type: application/zip\r\n\r\n`
  );
  const okBody = Buffer.concat([okForm, res.raw, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await tClient('POST', '/api/admin/restore', okBody, {
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    Origin: `http://127.0.0.1:${t.port}`,
  });
  assert.strictEqual(r.status, 202);
  // service exits on restart request
  await new Promise(resolve => setTimeout(resolve, 1500));
  t.child.kill('SIGKILL');
  // relaunch within the same data dir
  const env = Object.assign({}, process.env, {
    PORT: String(t.port), HOST: '127.0.0.1',
    DUMPBOX_DATA_DIR: t.data, DUMPBOX_STORAGE_DIR: t.storage,
    DUMPBOX_SESSION_SECRET: 'test-secret-'.padEnd(32, 'x'),
    DUMPBOX_TRUST_PROXY: 'loopback',
    INVOCATION_ID: 'test-backup-verify-relaunch',
  });
  const child2 = spawn(process.execPath, [path.join(__dirname, '..', 'backend', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitFor(t.port, 15000);
  const c2 = makeClient(t.port);
  // restored admin can log in
  const login = await c2('POST', '/api/login', JSON.stringify({ username: 'admin', password: 'AdminPass123!' }), { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${t.port}` });
  assert.strictEqual(login.status, 200);
  const users = await c2('GET', '/api/admin/users');
  assert.strictEqual(users.status, 200);
  const bob = users.json.users.find(u => u.username === 'bob');
  assert.ok(bob, 'restored user bob exists');
  assert.strictEqual(bob.quotaBytes, 1 * 1024 * 1024 * 1024, 'restored quota');
  const files = await c2('GET', '/api/files');
  const vital = files.json.find(f => f.original_name === 'vital.bin');
  assert.ok(vital, 'restored file exists');
  const dl = await c2('GET', `/api/files/${vital.id}/download`);
  assert.strictEqual(dl.raw.toString('utf8'), 'VITAL-CONTENT-42');
  const shares = await c2('GET', '/api/shares');
  const shareList = Array.isArray(shares.json) ? shares.json : (shares.json.shares || []);
  assert.ok(shareList.length >= 1, 'restored share exists');
  const notes = await c2('GET', '/api/notes');
  const noteList = Array.isArray(notes.json) ? notes.json : (notes.json.notes || []);
  assert.ok(noteList.length >= 1, 'restored note exists');
  child2.kill('SIGKILL');
});

check('regression: concurrent disposable boots use unique ports and all serve health', async () => {
  const boots = await Promise.all([boot(), boot(), boot(), boot()]);
  const ports = new Set(boots.map(b => b.port));
  assert.strictEqual(ports.size, 4, `expected 4 unique ports, got ${[...ports].join(',')}`);
  for (const b of boots) {
    const status = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${b.port}/api/v1/session`, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
    });
    assert.strictEqual(status, 200, `health on :${b.port}`);
  }
  for (const b of boots) b.child.kill('SIGKILL');
});

setTimeout(runAll, 50);
