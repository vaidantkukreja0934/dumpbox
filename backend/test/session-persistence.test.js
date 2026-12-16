'use strict';
/*
 * Session persistence regression test.
 *
 * Requirement: a logged-in browser stays logged in across app/container
 * restarts and reboots while the session is valid (30-day cookie), without
 * weakening expiry. That needs BOTH ingredients to survive a restart:
 *   1. the session store (SQLite table in the app DB, not memory), and
 *   2. a stable session secret (env or /data/.session-secret file).
 * This test boots the real setupSession() twice — closing the DB between
 * boots to simulate a process/container restart — and requires the cookie
 * from boot 1 to still resolve its session data on boot 2. A boot with a
 * different secret must NOT accept the cookie.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');
const express = require('express');

const ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-test-'));
const DB_FILE = path.join(ROOT_DIR, 'dumpbox.db');
process.env.DUMPBOX_DATA_DIR = ROOT_DIR;
process.env.DUMPBOX_STORAGE_DIR = path.join(ROOT_DIR, 'storage');
fs.mkdirSync(process.env.DUMPBOX_STORAGE_DIR, { recursive: true });
// High-diversity (>=32 chars) so getSessionSecret()'s strength check passes.
const SECRET_A = 'aB3$fK9!xQ7#mZ2@pL8%wR5^yN4&sD6*gH1(jK0';
const SECRET_B = 'Zx9#Qw2!eR5$tyU8%ioP3^aS6&dfG1*hJ4(kL7';

const { setupSession } = require('../core/auth');

function boot(secret, { secureCookie = false } = {}) {
  process.env.DUMPBOX_SESSION_SECRET = secret;
  process.env.DUMPBOX_COOKIE_SECURE = secureCookie ? '1' : '0';
  const db = new Database(DB_FILE);
  const app = express();
  if (secureCookie) {
    // Simulate the trusted TLS-terminating proxy (loopback) so req.secure.
    app.set('trust proxy', 'loopback');
  }
  setupSession(app, db);
  app.get('/login', (req, res) => {
    req.session.userId = 42;
    res.json({ ok: true });
  });
  app.get('/whoami', (req, res) => res.json({ userId: req.session?.userId ?? null }));
  return { app, db };
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { server, port: server.address().port };
}

function get(port, urlPath, { cookie = null, forwardedProto = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (forwardedProto) headers['X-Forwarded-Proto'] = forwardedProto;
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('session cookie survives a full process restart (store + secret stable)', async () => {
  // Boot 1: log in, capture the cookie.
  const boot1 = boot(SECRET_A);
  const { server: s1, port: p1 } = await listen(boot1.app);
  const login = await get(p1, '/login');
  assert.equal(login.status, 200);
  const setCookie = login.headers['set-cookie']?.[0] || '';
  assert.match(setCookie, /^connect\.sid=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  // express-session renders maxAge as Expires (some versions Max-Age); the
  // expiry must land ~30 days out so logins survive restarts/reboots.
  const maxAge = /Max-Age=(\d+)/i.exec(setCookie);
  const expires = /Expires=([^;]+)/i.exec(setCookie);
  assert.ok(maxAge || expires, `cookie must carry an expiry: ${setCookie}`);
  if (maxAge) {
    assert.equal(Number(maxAge[1]), 30 * 24 * 60 * 60, '30-day session cookie');
  } else {
    const deltaDays = (Date.parse(expires[1]) - Date.now()) / 86400000;
    assert.ok(deltaDays > 29 && deltaDays <= 30.05, `cookie expiry ~30 days out, got ${deltaDays}d`);
  }
  const cookie = setCookie.split(';')[0];

  const who1 = await get(p1, '/whoami', { cookie });
  assert.equal(who1.body.userId, 42);

  // Simulate container restart: servers down, DB handle closed.
  s1.closeAllConnections();
  s1.close();
  boot1.db.close();

  try { fs.rmSync(path.join(ROOT_DIR, '.session-secret'), { force: true }); } catch { /* env secret path */ }

  // Boot 2: same DB file + same secret (as after a reboot) -> still logged in.
  const boot2 = boot(SECRET_A);
  const { server: s2, port: p2 } = await listen(boot2.app);
  const who2 = await get(p2, '/whoami', { cookie });
  assert.equal(who2.body.userId, 42, 'session must survive restart with stable secret');

  // Boot 3: different secret (rotated/lost) -> cookie correctly rejected.
  s2.closeAllConnections();
  s2.close();
  boot2.db.close();
  const boot3 = boot(SECRET_B);
  const { server: s3, port: p3 } = await listen(boot3.app);
  const who3 = await get(p3, '/whoami', { cookie });
  assert.equal(who3.body.userId, null, 'cookie signed with another secret must not validate');
  s3.closeAllConnections();
  s3.close();
  boot3.db.close();
});

test('Secure flag is set when DUMPBOX_COOKIE_SECURE=1 behind a trusted proxy', async () => {
  const b = boot(SECRET_A, { secureCookie: true });
  const { server, port } = await listen(b.app);
  const login = await get(port, '/login', { forwardedProto: 'https' });
  const setCookie = login.headers['set-cookie']?.[0] || '';
  assert.match(setCookie, /;\s*Secure(?:;|$)/i, `expected Secure cookie, got: ${setCookie}`);
  server.closeAllConnections();
  server.close();
  b.db.close();
});
