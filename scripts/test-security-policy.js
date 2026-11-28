'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// Task A: cross-origin / transport security policy (2026-11-14).
//
// Verifies the explicit policy implemented in backend/core/security.js:
//   - remote insecure HTTP is rejected for state-changing requests;
//   - loopback HTTP is an explicit, narrowly restricted exception;
//   - HTTPS reverse proxy (trusted forwarded protocol) is accepted and issues
//     secure cookies;
//   - origin/host mismatch, null origin, and missing origin on
//     cookie-authenticated mutations are rejected;
//   - session cookies carry the expected flags;
//   - login works without origin metadata (initial login), sessions are
//     regenerated on login (fixation protection), and authenticated requests
//     follow a successful login (including the native gateway login path).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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

function sidFromSetCookie(setCookie) {
  const raw = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie || '');
  const m = /(?:^|;)\s*(connect\.sid=[^;]+)/i.exec(raw);
  return m ? m[1] : null;
}

async function boot({ secureCookies }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-secpol-'));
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
      DUMPBOX_TRUST_PROXY: 'loopback',
      ...(secureCookies ? { DUMPBOX_COOKIE_SECURE: '1' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.resume();
  child.stderr.resume();
  assert.ok(await waitFor(base), 'backend not ready');
  return { base, root, child };
}

// Raw HTTP client so we can observe Set-Cookie headers directly (undici fetch
// hides them on some Node versions).
function send(base) {
  const { hostname, port } = new URL(base);
  return async (method, p, { headers = {}, body, raw } = {}) => {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname,
        port,
        path: p,
        method,
        headers: {
          ...headers,
          ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
        },
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          setCookie: res.headers['set-cookie'] || [],
        }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(raw ? body : JSON.stringify(body));
      req.end();
    });
  };
}

const ALOGIN = { username: 'owner', password: 'OwnerPass123!' };

async function main() {
  // --- Instance A: secure-cookie profile (HTTPS deployment) ---
  const A = await boot({ secureCookies: true });
  const reqA = send(A.base);
  const portA = new URL(A.base).port;
  const httpsHdrs = { 'x-forwarded-proto': 'https', origin: `https://127.0.0.1:${portA}` };
  try {
    const setup = await reqA('POST', '/api/setup', { body: ALOGIN });
    assert.equal(setup.status, 200, `setup expected 200, got ${setup.status}`);

    // Loopback HTTP is allowed by policy for state-changing requests (initial
    // login omits origin metadata), but express-session withholds the Secure
    // cookie over a plain-HTTP connection.
    const login = await reqA('POST', '/api/login', { body: ALOGIN });
    assert.equal(login.status, 200, `loopback HTTP login expected 200, got ${login.status}`);
    assert.equal(sidFromSetCookie(login.setCookie), null, 'no Secure cookie over plain HTTP in secure profile');

    // Native gateway login (no browser origin metadata) works over loopback.
    const nativeLogin = await reqA('POST', '/api/v1/native/login', {
      body: { username: 'owner', password: 'OwnerPass123!', deviceName: 'secpol-test' },
    });
    assert.equal(nativeLogin.status, 200, `native login expected 200, got ${nativeLogin.status}: ${nativeLogin.body}`);

    // Trusted forwarded protocol (HTTPS reverse proxy): secure cookie issued,
    // session works end-to-end.
    const httpsLogin = await reqA('POST', '/api/login', { headers: httpsHdrs, body: ALOGIN });
    assert.equal(httpsLogin.status, 200, `forwarded HTTPS login expected 200, got ${httpsLogin.status}`);
    const sid1 = sidFromSetCookie(httpsLogin.setCookie);
    assert.ok(sid1, 'forwarded HTTPS login sets connect.sid');
    const cookieHeader = httpsLogin.setCookie.join('; ');
    assert.match(cookieHeader, /HttpOnly/i, 'cookie is HttpOnly');
    assert.match(cookieHeader, /SameSite=Lax/i, 'cookie is SameSite=Lax');
    assert.match(cookieHeader, /\bSecure\b/i, 'cookie is Secure under forwarded HTTPS');

    const files = await reqA('GET', '/api/files', { headers: { cookie: sid1 } });
    assert.equal(files.status, 200, `authenticated GET /api/files expected 200, got ${files.status}`);

    const mkdir = await reqA('POST', '/api/folders', {
      headers: { cookie: sid1, ...httpsHdrs },
      body: { name: 'PolicyTest' },
    });
    assert.equal(mkdir.status, 200, `forwarded-HTTPS mutation expected 200, got ${mkdir.status}`);

    // Remote insecure HTTP is rejected even with a matching origin.
    const remote = await reqA('POST', '/api/folders', {
      headers: { cookie: sid1, origin: 'http://192.168.1.50', host: '192.168.1.50' },
      body: { name: 'RemoteTest' },
    });
    assert.equal(remote.status, 403, `remote insecure HTTP expected 403, got ${remote.status}`);
    assert.match(remote.body, /Remote insecure HTTP/i, 'remote-insecure rejection message');

    // Invalid origin (cross-host) is rejected.
    const badOrigin = await reqA('POST', '/api/folders', {
      headers: { cookie: sid1, origin: 'http://evil.example', host: `127.0.0.1:${portA}` },
      body: { name: 'X' },
    });
    assert.equal(badOrigin.status, 403, `cross-origin expected 403, got ${badOrigin.status}`);

    // Null origin is rejected.
    const nullOrigin = await reqA('POST', '/api/folders', {
      headers: { cookie: sid1, origin: 'null' },
      body: { name: 'Y' },
    });
    assert.equal(nullOrigin.status, 403, `null origin expected 403, got ${nullOrigin.status}`);

    // Missing origin on a cookie-authenticated mutation is rejected.
    const noOrigin = await reqA('POST', '/api/folders', {
      headers: { cookie: sid1 },
      body: { name: 'Z' },
    });
    assert.equal(noOrigin.status, 403, `missing origin expected 403, got ${noOrigin.status}`);

    // Logout, then the session cookie must no longer authenticate.
    const logout = await reqA('POST', '/api/logout', { headers: { cookie: sid1, ...httpsHdrs } });
    assert.equal(logout.status, 200, `logout expected 200, got ${logout.status}`);
    const afterLogout = await reqA('GET', '/api/files', { headers: { cookie: sid1 } });
    assert.equal(afterLogout.status, 401, `post-logout GET expected 401, got ${afterLogout.status}`);

    // Login again: session id must be regenerated (fixation protection).
    const login2 = await reqA('POST', '/api/login', { headers: httpsHdrs, body: ALOGIN });
    assert.equal(login2.status, 200, 're-login expected 200');
    const sid2 = sidFromSetCookie(login2.setCookie);
    assert.ok(sid2 && sid2 !== sid1, 'session id regenerated on login');
  } finally {
    A.child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 400));
    if (A.child.exitCode === null) A.child.kill('SIGKILL');
    try { fs.rmSync(A.root, { recursive: true, force: true }); } catch {}
  }

  // --- Instance B: insecure-cookie profile (plain loopback/LAN HTTP) ---
  const B = await boot({ secureCookies: false });
  const reqB = send(B.base);
  try {
    const setup = await reqB('POST', '/api/setup', { body: ALOGIN });
    assert.equal(setup.status, 200, 'setup B expected 200');
    const login = await reqB('POST', '/api/login', { body: ALOGIN });
    assert.equal(login.status, 200, 'login B expected 200');
    const sid = sidFromSetCookie(login.setCookie);
    assert.ok(sid, 'login B sets connect.sid');
    const cookieHeader = login.setCookie.join('; ');
    assert.match(cookieHeader, /HttpOnly/i, 'cookie HttpOnly');
    assert.doesNotMatch(cookieHeader, /\bSecure\b/i, 'cookie NOT Secure when DUMPBOX_COOKIE_SECURE is unset');

    // Loopback HTTP mutation with matching origin is allowed.
    const mkdir = await reqB('POST', '/api/folders', {
      headers: { cookie: sid, origin: B.base },
      body: { name: 'LoopbackTest' },
    });
    assert.equal(mkdir.status, 200, `loopback mutation expected 200, got ${mkdir.status}`);
  } finally {
    B.child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 400));
    if (B.child.exitCode === null) B.child.kill('SIGKILL');
    try { fs.rmSync(B.root, { recursive: true, force: true }); } catch {}
  }

  console.log('Security policy tests passed: loopback HTTP carve-out, remote insecure HTTP rejection, HTTPS forwarded protocol, invalid/null/missing origin rejection, cookie flags, session regeneration, logout invalidation, native login.');
}

main().catch(error => { console.error(error); process.exit(1); });
