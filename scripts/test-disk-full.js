#!/usr/bin/env node
// P3: disk-full handling — with the low-disk simulation enabled, an upload
// must fail with HTTP 507 DISK_FULL *before* any file is committed, leave no
// DB rows, and report a clear actionable message. No partial/misleading state.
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
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer(); server.unref();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function makeClient(base) {
  let cookie = '';
  return {
    async request(method, route, body, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin) headers.Origin = base;
      if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, {
        method, headers,
        body: body instanceof FormData ? body : (body !== undefined ? JSON.stringify(body) : init.body),
        signal: AbortSignal.timeout(10000)
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text };
    }
  };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-disk-full-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_TEST_SIMULATE_LOW_DISK: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  const client = makeClient(base);
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      if (child.exitCode !== null) throw new Error(`backend exited early:\n${log}`);
      try { const r = await client.request('GET', '/api/session'); if (r.status === 200) { ready = true; break; } } catch {}
      await pause(200);
    }
    assert.ok(ready, 'backend did not become ready');

    const setup = await client.request('POST', '/api/setup', { username: 'tester', password: 'pw-tester-123' });
    assert.ok([200, 201].includes(setup.status), `setup ${setup.status}`);

    const fd = new FormData();
    fd.append('files', new Blob([Buffer.from('hello disk')]), 'hello-disk.txt');
    const up = await client.request('POST', '/api/upload', fd);
    assert.equal(up.status, 507, `expected 507, got ${up.status}: ${up.text}`);
    assert.equal(up.body?.error?.code, 'DISK_FULL');
    assert.match(up.body?.error?.message || '', /disk/i);

    // No file must have been committed (no misleading success state).
    const list = await client.request('GET', '/api/files');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, []);
    const db = new Database(path.join(data, 'dumpbox.db'));
    const rowCount = db.prepare('SELECT COUNT(*) AS n FROM files').get().n;
    db.close();
    assert.equal(rowCount, 0, 'files rows must remain empty');

    console.log('P3 disk-full upload: PASS');
  } finally {
    child.kill('SIGTERM');
    await pause(300);
    if (child.exitCode === null) child.kill('SIGKILL');
    await pause(200);
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exit(1); });
