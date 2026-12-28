'use strict';
/*
 * Session management API tests.
 *
 * Covers:
 *   GET  /api/sessions           -> lists the caller's sessions
 *   DELETE /api/sessions/:id     -> revokes the caller's current session
 *   GET  /api/admin/users/:id/sessions -> admin lists another user's sessions
 *   DELETE /api/admin/users/:id/sessions/:id -> admin revokes another user's session
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');
const express = require('express');
const cookieParser = require('cookie-parser');

const SECRET = 'aB3$fK9!xQ7#mZ2@pL8%wR5^yN4&sD6*gH1(jK0';

const { setupSession } = require('../core/auth');
const { requireAccountOwner, accountOwnerId } = require('../core/account-principal');
const registerSessionApi = require('../core/sessions');

function createDb(rootDir) {
  const db = new Database(path.join(rootDir, 'dumpbox.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      role TEXT NOT NULL DEFAULT 'USER',
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT NOT NULL PRIMARY KEY,
      sess JSON NOT NULL,
      expire TEXT NOT NULL
    );
  `);
  const ins = db.prepare('INSERT INTO users (username,role,enabled) VALUES (?,?,1)');
  ins.run('alice', 'USER');
  ins.run('bob', 'USER');
  ins.run('carol', 'ADMIN');
  return db;
}

function boot(db) {
  process.env.DUMPBOX_SESSION_SECRET = SECRET;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  setupSession(app, db);
  app.use((req, res, next) => {
    if (req.session?.user) {
      req.authPrincipal = { type: 'session', user: req.session.user, sessionId: req.sessionID };
    }
    next();
  });
  registerSessionApi({ app, db, auth: (req, res, next) => {
    if (!req.session?.user) return res.status(401).json({ error: 'Login required' });
    next();
  }, admin: (req, res, next) => {
    if (!req.session?.user || req.session.user.role !== 'ADMIN') return res.status(403).json({ error: 'Admin required' });
    next();
  }, audit: { record: () => {} } });
  app.post('/test-login', (req, res) => {
    const u = db.prepare('SELECT id,username,role FROM users WHERE username=?').get(req.body.username);
    if (!u) return res.status(401).json({ error: 'Unknown user' });
    req.session.user = { id: u.id, username: u.username, role: u.role };
    res.json({ ok: true });
  });
  app.get('/test-whoami', (req, res) => res.json({ user: req.session?.user ?? null, sid: req.sessionID }));
  return { app, db };
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { server, port: server.address().port };
}

function request(port, method, urlPath, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body) { headers['Content-Type'] = 'application/json'; }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: (() => { try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return Buffer.concat(chunks).toString('utf8'); } })(),
      }));
    });
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body)); else req.end();
  });
}

async function login(port, username) {
  const r = await request(port, 'POST', '/test-login', { body: { username } });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
  return r.headers['set-cookie']?.[0] || '';
}

test('GET /api/sessions lists the caller\'s sessions, marks current', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const cookie = await login(port, 'alice');
    const who = await request(port, 'GET', '/test-whoami', { cookie });
    assert.equal(who.status, 200);
    const sid = who.body.sid;
    assert.ok(sid, 'session id present');

    const list = await request(port, 'GET', '/api/sessions', { cookie });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(Array.isArray(list.body.sessions));
    assert.equal(list.body.sessions.length, 1);
    assert.equal(list.body.sessions[0].current, true);
    assert.ok(list.body.sessions[0].id, 'session has a handle id');
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

test('DELETE /api/sessions/:id revokes the caller\'s current session', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const cookie = await login(port, 'alice');
    const who = await request(port, 'GET', '/test-whoami', { cookie });
    assert.equal(who.status, 200);

    const list = await request(port, 'GET', '/api/sessions', { cookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.sessions.length, 1);
    assert.equal(list.body.sessions[0].current, true);

    // Revoke the caller's own current session
    const revoke = await request(port, 'DELETE', '/api/sessions/' + list.body.sessions[0].id, { cookie });
    assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
    assert.equal(revoke.body.ok, true);
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

test('Admin can list and revoke any user\'s sessions', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const adminCookie = await login(port, 'carol');
    const bobCookie = await login(port, 'bob');

    const whoB = await request(port, 'GET', '/test-whoami', { cookie: bobCookie });
    assert.equal(whoB.status, 200);
    const bobUserId = whoB.body.user.id;

    const list = await request(port, 'GET', '/api/admin/users/' + bobUserId + '/sessions', { cookie: adminCookie });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(Array.isArray(list.body.sessions));
    assert.equal(list.body.sessions.length, 1);
    assert.equal(list.body.sessions[0].current, false);

    const handle = list.body.sessions[0].id;
    const revoke = await request(port, 'DELETE', '/api/admin/users/' + bobUserId + '/sessions/' + handle, { cookie: adminCookie });
    assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
    assert.equal(revoke.body.ok, true);

    const listAgain = await request(port, 'GET', '/api/admin/users/' + bobUserId + '/sessions', { cookie: adminCookie });
    assert.equal(listAgain.status, 200);
    assert.equal(listAgain.body.sessions.length, 0);
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

test('Non-admin cannot access admin session endpoints', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const aliceCookie = await login(port, 'alice');
    const who = await request(port, 'GET', '/test-whoami', { cookie: aliceCookie });
    const aliceId = who.body.user.id;

    const list = await request(port, 'GET', '/api/admin/users/' + aliceId + '/sessions', { cookie: aliceCookie });
    assert.equal(list.status, 403);
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});


test("Cross-user access: user cannot see another user's sessions via GET /api/sessions", async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const aliceCookie = await login(port, 'alice');
    const bobCookie = await login(port, 'bob');

    // Bob creates a session, then Alice tries to list sessions - she only sees her own
    const bobList = await request(port, 'GET', '/api/sessions', { cookie: bobCookie });
    assert.equal(bobList.status, 200);
    assert.equal(bobList.body.sessions.length, 1);

    const aliceList = await request(port, 'GET', '/api/sessions', { cookie: aliceCookie });
    assert.equal(aliceList.status, 200);
    assert.equal(aliceList.body.sessions.length, 1);
    assert.equal(aliceList.body.sessions[0].current, true);
    // Alice's session is not Bob's session
    assert.notEqual(aliceList.body.sessions[0].id, bobList.body.sessions[0].id);
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

test('DELETE /api/sessions/:id returns 404 for a session not owned by the caller', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const aliceCookie = await login(port, 'alice');
    const bobCookie = await login(port, 'bob');

    // Bob lists his sessions to get a handle
    const bobList = await request(port, 'GET', '/api/sessions', { cookie: bobCookie });
    assert.equal(bobList.status, 200);
    const bobHandle = bobList.body.sessions[0].id;

    // Alice tries to revoke Bob's session
    const revoke = await request(port, 'DELETE', '/api/sessions/' + bobHandle, { cookie: aliceCookie });
    assert.equal(revoke.status, 404, JSON.stringify(revoke.body));
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

test('Revoking current session invalidates it', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const { app } = boot(db);
  const { server, port } = await listen(app);
  try {
    const cookie = await login(port, 'alice');

    // List sessions - current session present
    const list = await request(port, 'GET', '/api/sessions', { cookie });
    assert.equal(list.body.sessions.length, 1);
    assert.equal(list.body.sessions[0].current, true);
    const sid = list.body.sessions[0].id;

    // Revoke the current session
    const revoke = await request(port, 'DELETE', '/api/sessions/' + sid, { cookie });
    assert.equal(revoke.status, 200);

    // The old cookie is now invalid (session destroyed)
    const after = await request(port, 'GET', '/api/sessions', { cookie });
    assert.equal(after.status, 401);
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

test('GET /api/sessions returns 503 when audit is unavailable', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-session-mgmt-test-'));
  const db = createDb(rootDir);
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const { setupSession } = require('../core/auth');
  const { requireAccountOwner, accountOwnerId } = require('../core/account-principal');
  const registerSessionApi = require('../core/sessions');

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  setupSession(app, db);
  app.use((req, res, next) => {
    if (req.session?.user) {
      req.authPrincipal = { type: 'session', user: req.session.user, sessionId: req.sessionID };
    }
    next();
  });
  registerSessionApi({ app, db, auth: (req, res, next) => {
    if (!req.session?.user) return res.status(401).json({ error: 'Login required' });
    next();
  }, admin: (req, res, next) => {
    if (!req.session?.user || req.session.user.role !== 'ADMIN') return res.status(403).json({ error: 'Admin required' });
    next();
  }, audit: {} }); // audit.record is undefined -> 503

  app.post('/test-login', (req, res) => {
    const u = db.prepare('SELECT id,username,role FROM users WHERE username=?').get(req.body.username);
    if (!u) return res.status(401).json({ error: 'Unknown user' });
    req.session.user = { id: u.id, username: u.username, role: u.role };
    res.json({ ok: true });
  });

  const { server, port } = await listen(app);
  try {
    const cookie = await login(port, 'alice');
    const r = await request(port, 'GET', '/api/sessions', { cookie });
    assert.equal(r.status, 503);
  } finally {
    server.closeAllConnections(); server.close(); db.close();
  }
});

