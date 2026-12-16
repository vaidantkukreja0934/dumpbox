'use strict';
/*
 * Regression test for the Nautilus "Access was denied" failure.
 *
 * Production shape: Tailscale Serve terminates TLS on :8444 and proxies plain
 * HTTP to 127.0.0.1:${PORT} under the /dumpbox route. server.js strips the
 * /dumpbox prefix, then security.sameOriginMutations runs before the WebDAV
 * router. PROPFIND is not in SAFE_METHODS, so behind a TLS-terminating proxy
 * (without DUMPBOX_TRUST_PROXY) every PROPFIND was rejected with
 * 403 "Remote insecure HTTP is not allowed" before WebDAV auth ever ran —
 * GVFS surfaces that as "Access was denied" regardless of credentials.
 *
 * These tests reproduce that topology: non-loopback Host header plus
 * X-Forwarded-Proto: https, trust proxy off.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// Fresh data/storage roots must exist before db.js is required.
const ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-webdav-test-'));
for (const dir of ['data', 'storage/active', 'storage/trash', 'storage/rooms']) {
  fs.mkdirSync(path.join(ROOT_DIR, dir), { recursive: true });
}
process.env.DUMPBOX_DATA_DIR = path.join(ROOT_DIR, 'data');
process.env.DUMPBOX_STORAGE_DIR = path.join(ROOT_DIR, 'storage');
// db.js refuses to invent a database; an empty file migrates to full schema.
const seedDb = new (require('better-sqlite3'))(path.join(ROOT_DIR, 'data', 'dumpbox.db'));
seedDb.exec('CREATE TABLE t(x)');
seedDb.close();

const express = require('express');
const dbModule = require('../core/db');
const storageModule = require('../core/storage');
const security = require('../core/security');
const { createWebDAV } = require('../core/webdav');

const db = dbModule.db;
const webdav = createWebDAV(dbModule, storageModule, {
  audit: { record() {} },
  lockTokenKey: 'test-lock-key-0123456789abcdef0123456789',
  publicPrefix: '/dumpbox',
});

// --- seed users / folders / credentials -------------------------------------
const now = new Date().toISOString();
db.prepare("INSERT INTO users (username, password, enabled, created_at) VALUES ('alice', 'x', 1, ?)")
  .run(now);
db.prepare("INSERT INTO users (username, password, enabled, created_at) VALUES ('bob', 'x', 1, ?)")
  .run(now);
const aliceId = db.prepare("SELECT id FROM users WHERE username='alice'").get().id;
const bobId = db.prepare("SELECT id FROM users WHERE username='bob'").get().id;
// bob's credential is minted while enabled, then the account is disabled.
const bobToken = webdav.createCredential('bob', 'bob-device');
db.prepare('UPDATE users SET enabled=0 WHERE id=?').run(bobId);

const aliceToken = webdav.createCredential('alice', 'alice-device');
const revokedToken = webdav.createCredential('alice', 'alice-old-device');
const revokedId = webdav.listCredentials('alice').find(c => c.label === 'alice-old-device').id;
assert.equal(webdav.revokeCredential(revokedId, 'alice'), true);

db.prepare('INSERT INTO folders (name, path, created_at, user_id) VALUES (?,?,?,?)')
  .run('Docs', 'Docs', now, aliceId);

// --- app mirroring server.js ordering ---------------------------------------
const app = express();
// Production default when DUMPBOX_TRUST_PROXY is unset.
app.set('trust proxy', false);
// server.js:53-57 prefix strip for the /dumpbox proxy route.
app.use((req, res, next) => {
  if (req.url === '/dumpbox') req.url = '/';
  else if (req.url.startsWith('/dumpbox/')) req.url = req.url.slice('/dumpbox'.length);
  next();
});
app.use(security.sameOriginMutations);
app.use('/webdav', webdav.router());

let server;
let port;
test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
});
test.after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
});

function basic(username, token) {
  return 'Basic ' + Buffer.from(`${username}:${token}`).toString('base64');
}

// host: 'proxy' simulates Tailscale Serve (public TLS host, forwarded proto);
// host: 'loopback' is a direct local call.
function request({ method, urlPath, host = 'proxy', auth = null, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: {
        Host: host === 'proxy' ? 'vaidantkukrejapc.example.ts.net:8444' : `127.0.0.1:${port}`,
        ...(host === 'proxy' ? { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '100.84.12.11' } : {}),
        ...(auth ? { Authorization: auth } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const ALICE = () => basic('alice', aliceToken);
const ROOT = '/dumpbox/webdav/';

test('setup: PUT a file via loopback so GET/PROPFIND have real content', async () => {
  const put = await request({
    method: 'PUT', urlPath: '/dumpbox/webdav/FILES/Docs/a.txt',
    host: 'loopback', auth: ALICE(), body: 'hello-dav',
  });
  assert.ok(put.status >= 200 && put.status < 300, `PUT loopback -> ${put.status} ${put.body}`);
});

test('PROPFIND root via TLS-terminating proxy lists FILES and DUMP (Nautilus mount)', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, auth: ALICE(), headers: { Depth: '1' } });
  assert.equal(res.status, 207, `expected 207, got ${res.status}: ${res.body}`);
  assert.match(res.body, /<D:multistatus/);
  assert.match(res.body, /\/dumpbox\/webdav\/FILES\//);
  assert.match(res.body, /\/dumpbox\/webdav\/DUMP\//);
});

test('PROPFIND Depth 0 at root returns only the collection itself', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, auth: ALICE(), headers: { Depth: '0' } });
  assert.equal(res.status, 207);
  assert.match(res.body, /<D:href>\/dumpbox\/webdav\/<\/D:href>/);
  assert.doesNotMatch(res.body, /\/dumpbox\/webdav\/FILES\//);
});

test('PROPFIND nested folder via proxy lists its children with prefixed hrefs', async () => {
  const res = await request({
    method: 'PROPFIND', urlPath: '/dumpbox/webdav/FILES/Docs/',
    auth: ALICE(), headers: { Depth: '1' },
  });
  assert.equal(res.status, 207, `expected 207, got ${res.status}: ${res.body}`);
  assert.match(res.body, /\/dumpbox\/webdav\/FILES\/Docs\/a\.txt/);
});

test('unauthenticated PROPFIND via proxy is 401 with a challenge, not 403', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, headers: { Depth: '1' } });
  assert.equal(res.status, 401, `expected 401, got ${res.status}: ${res.body}`);
  assert.match(res.headers['www-authenticate'] || '', /Basic realm="DumpBox WebDAV"/);
});

test('invalid device token is 401', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, auth: basic('alice', 'wrong-token'), headers: { Depth: '1' } });
  assert.equal(res.status, 401);
});

test('revoked device token is 401', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, auth: basic('alice', revokedToken), headers: { Depth: '1' } });
  assert.equal(res.status, 401);
});

test('disabled user device token is 401', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, auth: basic('bob', bobToken), headers: { Depth: '1' } });
  assert.equal(res.status, 401);
});

test('account password is not accepted as a WebDAV credential', async () => {
  const res = await request({ method: 'PROPFIND', urlPath: ROOT, auth: basic('alice', 'x'), headers: { Depth: '1' } });
  assert.equal(res.status, 401);
});

test('OPTIONS with valid auth advertises DAV classes; without auth is 401', async () => {
  const ok = await request({ method: 'OPTIONS', urlPath: ROOT, auth: ALICE() });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.dav || '', /1/);
  const no = await request({ method: 'OPTIONS', urlPath: ROOT });
  assert.equal(no.status, 401);
});

test('GET a file via proxy returns its content', async () => {
  const res = await request({ method: 'GET', urlPath: '/dumpbox/webdav/FILES/Docs/a.txt', auth: ALICE() });
  assert.equal(res.status, 200, `expected 200, got ${res.status}`);
  assert.equal(res.body, 'hello-dav');
});

test('mutating WebDAV PUT via insecure remote still blocked (403 gate preserved)', async () => {
  // Without DUMPBOX_TRUST_PROXY the app cannot see the proxy's TLS, so
  // state-changing methods stay blocked; setting DUMPBOX_TRUST_PROXY=loopback
  // (docs/WEBDAV.md) is what enables uploads from Nautilus.
  const res = await request({ method: 'PUT', urlPath: '/dumpbox/webdav/FILES/Docs/b.txt', auth: ALICE(), body: 'nope' });
  assert.equal(res.status, 403, `expected 403, got ${res.status}`);
  assert.match(res.body, /Remote insecure HTTP is not allowed/);
});
