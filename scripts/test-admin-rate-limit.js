#!/usr/bin/env node
// P3: admin mutating endpoints are rate-limited (HTTP 429 + Retry-After),
// while read endpoints stay available. Uses a disposable backend with a small
// per-IP budget injected via DUMPBOX_ADMIN_RATE_MAX.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin) headers.Origin = base;
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, {
        method, headers,
        body: json !== undefined ? JSON.stringify(json) : init.body,
        signal: AbortSignal.timeout(10000)
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text, retryAfter: response.headers.get('retry-after') };
    }
  };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-rate-limit-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_ADMIN_RATE_MAX: '3' },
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

    // Mutating admin calls: first 3 are allowed (endpoint may still reject the
    // payload, that is fine — the limiter must let it through), the 4th must
    // be rate-limited.
    for (let i = 0; i < 3; i++) {
      const r = await client.request('POST', '/api/admin/users', { username: '', password: 'x' });
      assert.notEqual(r.status, 429, `request ${i + 1} should not be rate-limited (got ${r.status})`);
    }
    const blocked = await client.request('POST', '/api/admin/users', { username: '', password: 'x' });
    assert.equal(blocked.status, 429, `expected 429, got ${blocked.status}: ${blocked.text}`);
    assert.equal(blocked.body?.error?.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.retryAfter) >= 1, 'Retry-After header missing');

    // Read endpoints are not limited by this middleware.
    const reads = await client.request('GET', '/api/admin/settings');
    assert.equal(reads.status, 200, `GET settings after burst: ${reads.status}`);

    console.log('P3 admin rate-limit: PASS');
  } finally {
    child.kill('SIGTERM');
    await pause(300);
    if (child.exitCode === null) child.kill('SIGKILL');
    await pause(200);
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exit(1); });
