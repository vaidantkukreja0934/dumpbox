'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createFreshInstallMarker } = require('../backend/core/startup-storage-check');

const ROOT = path.join(__dirname, '..');
const children = [];
const cleanup = () => { for (const child of children) if (!child.killed) child.kill('SIGTERM'); };
process.on('exit', cleanup);

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const waitFor = async (url, log) => {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`backend did not become healthy: ${url}\n${fs.readFileSync(log, 'utf8').slice(-3000)}`);
};

const call = async (base, endpoint, options = {}) => {
  const response = await fetch(base + endpoint, {
    method: options.method || 'GET',
    headers: { ...(options.headers || {}), ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  let body;
  try { body = await response.json(); } catch { body = null; }
  const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  return { status: response.status, body, cookie: cookies.length ? cookies.map(c => c.split(';')[0]).join('; ') : null, headers: response.headers };
};

const callWithHost = (base, endpoint, hostHeader, body) => new Promise((resolve, reject) => {
  const url = new URL(base + endpoint);
  const payload = JSON.stringify(body);
  const request = http.request({
    hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
    headers: { Host: hostHeader, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
  }, response => {
    let text = '';
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      resolve({ status: response.statusCode, body: parsed, headers: response.headers });
    });
  });
  request.on('error', reject);
  request.end(payload);
});

const freshInstance = async (name, host, extraEnv = {}) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `udrop-setup-${name}-`));
  const data = path.join(tmp, 'data');
  const storage = path.join(tmp, 'storage');
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  createFreshInstallMarker({ dataDir: data, storageDir: storage });
  const port = await freePort();
  const log = path.join(tmp, 'server.log');
  const out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_SYSTEMD_UNIT: `setup-test-${name}.service`, DUMPBOX_SYSTEMD_SCOPE: 'user',
      PORT: String(port), HOST: host,
      ...extraEnv
    },
    stdio: ['ignore', out, out]
  });
  children.push(child);
  await waitFor(`http://127.0.0.1:${port}/api/session`, log);
  return { base: `http://127.0.0.1:${port}`, lanBase: `http://${lanAddress()}:${port}`, port, tmp, log };
};

let lan;
function lanAddress() {
  if (lan) return lan;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family === 'IPv4' && !entry.internal) { lan = entry.address; return lan; }
    }
  }
  throw new Error('no non-loopback IPv4 address available for the remote-setup test');
}

(async () => {
  const instance = await freshInstance('owner', '127.0.0.1');
  const tooShort = await call(instance.base, '/api/setup', { method: 'POST', body: { username: 'setup_owner', password: 'shorty' } });
  assert.equal(tooShort.status, 400, JSON.stringify(tooShort.body));
  assert.match(tooShort.body.error, /8–1024 characters/i);
  const stillOpen = await call(instance.base, '/api/session');
  assert.equal(stillOpen.status, 200, JSON.stringify(stillOpen.body));
  assert.equal(stillOpen.body.setup, true, 'setup must remain incomplete after a rejected password');
  console.log('PASS first-run setup rejects passwords under 8 characters without creating an administrator');

  const created = await call(instance.base, '/api/setup', { method: 'POST', body: { username: 'setup_owner', password: 'pw-setup-1234' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.ok(created.cookie);
  console.log('PASS fresh legitimate loopback setup creates the administrator');

  const after = await call(instance.base, '/api/setup', { method: 'POST', body: { username: 'other', password: 'x' } });
  assert.equal(after.status, 409, JSON.stringify(after.body));
  assert.match(after.body.error, /already completed/i);
  console.log('PASS completed setup returns 409 before validating or hashing the password');

  const login = await call(instance.base, '/api/login', { method: 'POST', body: { username: 'setup_owner', password: 'pw-setup-1234' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  console.log('PASS existing administrator can still sign in after setup');

  const throttled = await freshInstance('throttle', '127.0.0.1');
  let last;
  for (let i = 0; i < 9; i += 1) {
    last = await call(throttled.base, '/api/setup', { method: 'POST', body: { username: 'whoever', password: 'x' } });
    if (i < 8) assert.equal(last.status, 400, JSON.stringify(last.body));
  }
  assert.equal(last.status, 429, JSON.stringify(last.body));
  assert.ok(last.headers.get('retry-after'));
  console.log('PASS repeated setup attempts are rate-limited with Retry-After');

  const remote = await freshInstance('remote', '0.0.0.0', { DUMPBOX_ALLOW_WILDCARD_BIND: '1' });
  const denied = await call(remote.lanBase, '/api/setup', { method: 'POST', body: { username: 'remote_attacker', password: 'pw-remote-1234' } });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  console.log('PASS remote insecure HTTP mutations are denied');
  // A spoofed loopback Host header must not make a remote socket local. The
  // shared remote-HTTP guard now rejects it before the setup route runs.
  const spoofed = await callWithHost(remote.lanBase, '/api/setup', `127.0.0.1:${remote.port}`, { username: 'remote_attacker', password: 'pw-remote-1234' });
  assert.equal(spoofed.status, 403, JSON.stringify(spoofed.body));
  assert.match(spoofed.body.error, /Remote insecure HTTP is not allowed|loopback/i);
  console.log('PASS setup bootstrap rejects a non-loopback peer even with a loopback Host header');
  const local = await call(remote.base, '/api/setup', { method: 'POST', body: { username: 'local_owner', password: 'pw-local-12345' } });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  console.log('PASS loopback setup still works on a wildcard-bound instance');
})().then(() => {
  cleanup();
  console.log('setup bootstrap security: ALL PASS');
  process.exit(0);
}).catch(error => {
  cleanup();
  console.error(error);
  process.exit(1);
});
