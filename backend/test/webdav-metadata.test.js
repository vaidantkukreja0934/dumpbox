'use strict';
// Regression tests for WebDAV metadata agreement and duplicate DELETE (v1.1.3).
// PROPFIND, HEAD and GET must agree on ETag / Last-Modified / Content-Length
// (all derived from the physical file via weakEtagForStat), Range+If-Range
// must behave per RFC 9110, and DELETE must trash every duplicate active row
// for the logical name — not just the first (LIMIT 1) row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-webdav-meta-'));
for (const dir of ['data', 'storage/active', 'storage/trash', 'storage/rooms']) {
  fs.mkdirSync(path.join(ROOT_DIR, dir), { recursive: true });
}
process.env.DUMPBOX_DATA_DIR = path.join(ROOT_DIR, 'data');
process.env.DUMPBOX_STORAGE_DIR = path.join(ROOT_DIR, 'storage');
const seedDb = new (require('better-sqlite3'))(path.join(ROOT_DIR, 'data', 'dumpbox.db'));
seedDb.exec('CREATE TABLE t(x)');
seedDb.close();

const express = require('express');
const dbModule = require('../core/db');
const storageModule = require('../core/storage');
const { createWebDAV } = require('../core/webdav');
const { createManagedFileStore } = require('../core/managed-file-store');
const { weakEtagForStat } = require('../core/managed-file-http');

const db = dbModule.db;
const calls = { trashStart: [], trashed: [] };
const webdav = createWebDAV(dbModule, storageModule, {
  audit: { record() {} },
  lockTokenKey: 'test-lock-key-0123456789abcdef0123456789',
  onTrashStart: items => calls.trashStart.push(...items),
  onTrashed: id => calls.trashed.push(id),
});

const now = new Date().toISOString();
db.prepare("INSERT INTO users (username, password, enabled, created_at) VALUES ('alice', 'x', 1, ?), ('bob', 'x', 1, ?)")
  .run(now, now);
const aliceId = db.prepare("SELECT id FROM users WHERE username='alice'").get().id;
db.prepare('INSERT INTO folders (name, path, created_at, user_id) VALUES (?,?,?,?)')
  .run('Docs', 'Docs', now, aliceId);
const aliceToken = webdav.createCredential('alice', 'alice-device');
const bobToken = webdav.createCredential('bob', 'bob-device');

const app = express();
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

function request({ method, urlPath, auth, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { ...(auth ? { Authorization: auth } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}
const ALICE = 'Basic ' + Buffer.from(`alice:${aliceToken}`).toString('base64');
const BOB = 'Basic ' + Buffer.from(`bob:${bobToken}`).toString('base64');
const CONTENT = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const URL_PATH = '/webdav/FILES/Docs/meta.bin';

function propfindValue(xml, tag) {
  const m = xml.match(new RegExp(`<D:${tag}>([^<]*)</D:${tag}>`));
  if (!m) return null;
  return m[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

test('weakEtagForStat is exported and stable for identical stats', () => {
  assert.equal(typeof weakEtagForStat, 'function');
  assert.equal(weakEtagForStat(1000, 1234567890123), weakEtagForStat(1000, 1234567890123));
  assert.match(weakEtagForStat(1000, 1234567890123), /^W\/"/);
});

test('PUT then first GET returns exact bytes', async () => {
  const put = await request({ method: 'PUT', urlPath: URL_PATH, auth: ALICE, body: CONTENT });
  assert.ok(put.status >= 200 && put.status < 300, `PUT -> ${put.status}`);
  const get = await request({ method: 'GET', urlPath: URL_PATH, auth: ALICE });
  assert.equal(get.status, 200);
  assert.ok(get.body.equals(CONTENT));
});

test('PROPFIND/HEAD/GET validators agree', async () => {
  const pf = await request({ method: 'PROPFIND', urlPath: URL_PATH, auth: ALICE, headers: { Depth: '0' } });
  assert.equal(pf.status, 207, pf.body.toString());
  const xml = pf.body.toString();
  const etag = propfindValue(xml, 'getetag');
  const modified = propfindValue(xml, 'getlastmodified');
  const length = propfindValue(xml, 'getcontentlength');
  const displayname = propfindValue(xml, 'displayname');
  assert.ok(etag, 'PROPFIND must emit getetag');
  assert.ok(modified, 'PROPFIND must emit getlastmodified');
  assert.equal(length, String(CONTENT.length));
  assert.equal(displayname, 'meta.bin');

  const head = await request({ method: 'HEAD', urlPath: URL_PATH, auth: ALICE });
  assert.equal(head.status, 200);
  assert.equal(head.headers.etag, etag);
  assert.equal(head.headers['last-modified'], modified);
  assert.equal(head.headers['content-length'], String(CONTENT.length));

  const get = await request({ method: 'GET', urlPath: URL_PATH, auth: ALICE });
  assert.equal(get.headers.etag, etag);
  assert.equal(get.headers['last-modified'], modified);
});

test('Range and If-Range semantics', async () => {
  const pf = await request({ method: 'PROPFIND', urlPath: URL_PATH, auth: ALICE, headers: { Depth: '0' } });
  const xml = pf.body.toString();
  const etag = propfindValue(xml, 'getetag');
  const modified = propfindValue(xml, 'getlastmodified');

  const range = await request({ method: 'GET', urlPath: URL_PATH, auth: ALICE, headers: { Range: 'bytes=10-19' } });
  assert.equal(range.status, 206);
  assert.ok(range.body.equals(CONTENT.subarray(10, 20)));
  assert.equal(range.headers['content-range'], `bytes 10-19/${CONTENT.length}`);

  const rangedByDate = await request({ method: 'GET', urlPath: URL_PATH, auth: ALICE, headers: { Range: 'bytes=10-19', 'If-Range': modified } });
  assert.equal(rangedByDate.status, 206, 'If-Range with PROPFIND Last-Modified must keep the range');
  assert.ok(rangedByDate.body.equals(CONTENT.subarray(10, 20)));

  const rangedByWeakEtag = await request({ method: 'GET', urlPath: URL_PATH, auth: ALICE, headers: { Range: 'bytes=10-19', 'If-Range': etag } });
  assert.equal(rangedByWeakEtag.status, 200, 'a weak ETag can never strong-match If-Range; full body is correct');
  assert.ok(rangedByWeakEtag.body.equals(CONTENT));

  const inm = await request({ method: 'GET', urlPath: URL_PATH, auth: ALICE, headers: { 'If-None-Match': etag } });
  assert.equal(inm.status, 304);
});

test('DELETE trashes every duplicate active row for the logical name', async () => {
  const managed = createManagedFileStore({ activeRoot: storageModule.ACTIVE, trashRoot: storageModule.TRASH });
  const first = db.prepare("SELECT * FROM files WHERE user_id=? AND folder='Docs' AND original_name='meta.bin' AND trashed_at IS NULL").get(aliceId);
  assert.ok(first);
  const dupStored = `dup-${Date.now()}.bin`;
  const dupPath = managed.ownerPath({ ...first, stored_name: dupStored }, 'active');
  fs.mkdirSync(path.dirname(dupPath), { recursive: true });
  fs.copyFileSync(managed.ownerPath(first, 'active'), dupPath);
  const dupInfo = db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
    VALUES(?,?,?,?,?,?,?,?,NULL)`).run(first.original_name, dupStored, first.size, first.mime, now, 'Docs', aliceId, first.storage_root);
  const dupId = Number(dupInfo.lastInsertRowid);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM files WHERE user_id=? AND folder='Docs' AND original_name='meta.bin' AND trashed_at IS NULL").get(aliceId).c, 2);

  calls.trashStart.length = 0;
  calls.trashed.length = 0;
  const del = await request({ method: 'DELETE', urlPath: URL_PATH, auth: ALICE });
  assert.equal(del.status, 204, `DELETE -> ${del.status} ${del.body}`);
  assert.equal(db.prepare('SELECT trashed_at FROM files WHERE id=?').get(first.id).trashed_at !== null, true);
  assert.equal(db.prepare('SELECT trashed_at FROM files WHERE id=?').get(dupId).trashed_at !== null, true);
  assert.equal(calls.trashStart.length, 2, 'both inodes tombstoned before commit');
  assert.equal(calls.trashed.length, 2);
});

test('cross-user isolation: bob cannot DELETE alice files', async () => {
  const put = await request({ method: 'PUT', urlPath: '/webdav/FILES/Docs/bob-target.bin', auth: ALICE, body: 'alice-only' });
  assert.ok(put.status >= 200 && put.status < 300, `PUT -> ${put.status}`);
  const del = await request({ method: 'DELETE', urlPath: '/webdav/FILES/Docs/bob-target.bin', auth: BOB });
  assert.ok(del.status >= 400, `bob DELETE must fail, got ${del.status}`);
  const row = db.prepare("SELECT trashed_at FROM files WHERE user_id=? AND original_name='bob-target.bin'").get(aliceId);
  assert.equal(row.trashed_at, null);
});
