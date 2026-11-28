#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * HTTP-level login/session integration tests for DumpBox.
 *
 * Boots an isolated server on a random port with a disposable database and
 * verifies the real production topology: Tailscale Funnel terminates TLS and
 * forwards to the app over loopback HTTP, so the app must trust loopback
 * forwarded headers (DUMPBOX_TRUST_PROXY=loopback) to emit Secure cookies.
 *
 * Never touches the production database, sessions or configuration.
 */

const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// harness helpers
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitReady(base, child) {
  const deadline = Date.now() + 15000;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(`Test server did not become ready: ${lastErr && lastErr.message}`);
}

async function request(port, method, p, { headers = {}, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body */
  }
  return {
    status: res.status,
    json,
    setCookie: res.headers.get('set-cookie'),
  };
}

// ---------------------------------------------------------------------------
// trusted-proxy parser + proxy-addr boundaries (no server needed)
// ---------------------------------------------------------------------------

const { parseTrustedProxies } = require(path.join(ROOT, 'backend/core/trusted-proxy'));
const proxyaddr = require(path.join(ROOT, 'node_modules/proxy-addr'));

function testTrustedProxyParser() {
  assert.equal(parseTrustedProxies(undefined), false, 'unset env must disable trust');
  assert.equal(parseTrustedProxies(''), false, 'empty env must disable trust');
  assert.deepEqual(parseTrustedProxies('loopback'), ['loopback'], 'loopback must be accepted');
  assert.throws(() => parseTrustedProxies('*'), /cannot trust every proxy/);
  assert.throws(() => parseTrustedProxies('true'), /cannot trust every proxy/);
  assert.throws(() => parseTrustedProxies('loopback,loopback'), /duplicate/);
  assert.throws(() => parseTrustedProxies('10.0.0.1/99'), /invalid CIDR/);

  const loopbackOnly = proxyaddr.compile('loopback');
  assert.equal(loopbackOnly('127.0.0.1', 0), true, 'loopback IPv4 must be trusted');
  assert.equal(loopbackOnly('::1', 0), true, 'loopback IPv6 must be trusted');
  assert.equal(loopbackOnly('192.168.1.5', 0), false, 'LAN address must NOT be trusted');
  assert.equal(loopbackOnly('10.0.0.3', 0), false, 'private address must NOT be trusted');
}

// ---------------------------------------------------------------------------
// full server lifecycle (login/session/cookie/origin/prefix)
// ---------------------------------------------------------------------------

const USERNAME = 'tester';
const PASSWORD = 'pw-tester-123';
const HTTPS_ORIGIN = 'https://127.0.0.1';
const HTTP_ORIGIN = 'http://127.0.0.1';

function checkSecureCookie(setCookie, { expect = true } = {}) {
  if (!expect) {
    assert.equal(setCookie, null, 'must NOT receive a Set-Cookie header');
    return null;
  }
  assert.ok(setCookie, 'expected a Set-Cookie header');
  assert.match(setCookie, /connect\.sid=/, 'session cookie name');
  assert.match(setCookie, /Secure/i, 'Secure flag');
  assert.match(setCookie, /HttpOnly/i, 'HttpOnly flag');
  assert.match(setCookie, /SameSite=Lax/i, 'SameSite=Lax');
  assert.match(setCookie, /Path=\//i, 'Path=/');
  return setCookie.split(/;\s*/)[0]; // connect.sid=...
}

async function runServerFlow() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-login-test-'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'storage'), { recursive: true });
  const port = await freePort();
  const childEnv = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DUMPBOX_DATA_DIR: path.join(tmp, 'data'),
    DUMPBOX_STORAGE_DIR: path.join(tmp, 'storage'),
    DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
    DUMPBOX_COOKIE_SECURE: '1',
    DUMPBOX_TRUST_PROXY: 'loopback',
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));

  const base = `http://127.0.0.1:${port}`;
  const httpsHeaders = { 'X-Forwarded-Proto': 'https', Origin: `${HTTPS_ORIGIN}:${port}` };
  try {
    await waitReady(base, child);

    // --- setup (must also pass the origin gate) ---------------------------
    const setup = await request(port, 'POST', '/api/setup', {
      headers: httpsHeaders,
      body: { username: USERNAME, password: PASSWORD },
    });
    assert.equal(setup.status, 200, 'setup should succeed');
    assert.equal(setup.json.ok, true);

    // --- A. correct credentials through a Funnel-style HTTPS hop ----------
    const login = await request(port, 'POST', '/api/login', {
      headers: httpsHeaders,
      body: { username: USERNAME, password: PASSWORD },
    });
    assert.equal(login.status, 200, 'valid login should be 200');
    assert.equal(login.json.ok, true);
    assert.equal(login.json.user.username, USERNAME);
    assert.ok(login.json.user.id && login.json.user.role, 'session user payload');
    const sid = checkSecureCookie(login.setCookie);

    // --- B. incorrect credentials ----------------------------------------
    const bad = await request(port, 'POST', '/api/login', {
      headers: httpsHeaders,
      body: { username: USERNAME, password: 'wrong-password' },
    });
    assert.equal(bad.status, 401, 'bad password should be 401');
    assert.equal(bad.json.error, 'Invalid login');
    assert.equal(bad.setCookie, null, 'failed login must not issue a session cookie');

    // --- D. no cookie -> unauthenticated ---------------------------------
    const anon = await request(port, 'GET', '/api/session');
    assert.equal(anon.status, 200);
    assert.equal(anon.json.authenticated, false);
    assert.equal(anon.json.user, null);
    assert.equal(anon.json.setup, false, 'existing install must report setup=false (Login, not Create Account)');

    // --- E. invalid/forged cookie -> unauthenticated ----------------------
    const forged = await request(port, 'GET', '/api/session', {
      headers: { Cookie: 'connect.sid=s%3Aforged.invalid' },
    });
    assert.equal(forged.status, 200);
    assert.equal(forged.json.authenticated, false);

    // --- C. session persistence with the issued cookie --------------------
    const authed = await request(port, 'GET', '/api/session', {
      headers: { Cookie: sid },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.json.authenticated, true);
    assert.equal(authed.json.user.username, USERNAME);

    // --- F. proxy-trust guard: no forwarded proto -> no Secure cookie ------
    const noProto = await request(port, 'POST', '/api/login', {
      headers: { Origin: `${HTTPS_ORIGIN}:${port}` }, // no X-Forwarded-Proto
      body: { username: USERNAME, password: PASSWORD },
    });
    assert.equal(noProto.status, 200, 'origin gate passes (expected https from env)');
    assert.equal(noProto.json.ok, true);
    checkSecureCookie(noProto.setCookie, { expect: false }); // suppressed by express-session

    // Plain-HTTP origin must be rejected outright (HTTPS-only deployment).
    const plainOrigin = await request(port, 'POST', '/api/login', {
      headers: { Origin: `${HTTP_ORIGIN}:${port}` },
      body: { username: USERNAME, password: PASSWORD },
    });
    assert.equal(plainOrigin.status, 403, 'http origin must be rejected when https-only');
    assert.equal(plainOrigin.json.error, 'Cross-origin state-changing request rejected');

    // --- G. cross-origin rejection ----------------------------------------
    const cross = await request(port, 'POST', '/api/login', {
      headers: { 'X-Forwarded-Proto': 'https', Origin: 'https://evil.example' },
      body: { username: USERNAME, password: PASSWORD },
    });
    assert.equal(cross.status, 403, 'mismatched Origin must be rejected');
    assert.equal(cross.json.error, 'Cross-origin state-changing request rejected');

    // --- H. /dumpbox prefix lifecycle --------------------------------------
    const plogin = await request(port, 'POST', '/dumpbox/api/login', {
      headers: httpsHeaders,
      body: { username: USERNAME, password: PASSWORD },
    });
    assert.equal(plogin.status, 200);
    assert.equal(plogin.json.ok, true);
    const psid = checkSecureCookie(plogin.setCookie);
    const pauthed = await request(port, 'GET', '/dumpbox/api/session', {
      headers: { Cookie: psid },
    });
    assert.equal(pauthed.json.authenticated, true, 'prefixed session must authenticate');

    // --- I. repeat stability -------------------------------------------------
    for (let round = 1; round <= 2; round += 1) {
      const again = await request(port, 'POST', '/api/login', {
        headers: httpsHeaders,
        body: { username: USERNAME, password: PASSWORD },
      });
      assert.equal(again.status, 200, `repeat login round ${round}`);
      assert.equal(again.json.ok, true);
      const sid2 = checkSecureCookie(again.setCookie);
      const againAuthed = await request(port, 'GET', '/api/session', {
        headers: { Cookie: sid2 },
      });
      assert.equal(againAuthed.json.authenticated, true, `repeat session round ${round}`);
    }

    console.log(`test-login-flow: all checks passed (server on 127.0.0.1:${port})`);
    return 0;
  } catch (err) {
    console.error('test-login-flow FAILED');
    console.error(err && err.stack || err);
    console.error('--- server log tail ---');
    console.error(serverLog.slice(-4000));
    return 1;
  } finally {
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(3000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  testTrustedProxyParser();
  const code = await runServerFlow();
  process.exit(code);
}

main();
