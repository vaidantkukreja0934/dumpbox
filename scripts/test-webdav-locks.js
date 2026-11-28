#!/usr/bin/env node
// WebDAV lock-conflict semantics, depth-infinity enforcement, expiry handling,
// and quota-exceeded PUT rollback against a real disposable backend.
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
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) {
        headers.Origin = base;
      }
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, {
        method, headers,
        body: json !== undefined ? JSON.stringify(json) : init.body,
        signal: AbortSignal.timeout(15000)
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text, headers: response.headers };
    }
  };
}

const LOCK_XML = '<?xml version="1.0" encoding="utf-8"?>' +
  '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
  '<D:locktype><D:write/></D:locktype><D:owner>lock-test</D:owner></D:lockinfo>';

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-webdav-locks-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = ''; child.stdout.on('data', chunk => { logs += chunk; }); child.stderr.on('data', chunk => { logs += chunk; });
  let db = null;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/api/v1/session`)).ok) { ready = true; break; } } catch {}
      if (child.exitCode !== null) throw new Error(`Isolated server exited early: ${logs}`);
      await pause(100);
    }
    assert.ok(ready, `Isolated server did not start: ${logs}`);

    const admin = makeClient(base);
    assert.equal((await admin.request('POST', '/api/setup', { username: 'wdadmin', password: 'wd-admin-pass-123' })).status, 200);
    assert.equal((await admin.request('POST', '/api/login', { username: 'wdadmin', password: 'wd-admin-pass-123' })).status, 200);

    const created = await admin.request('POST', '/api/v1/webdav/credentials', { label: 'lock-test' });
    assert.equal(created.status, 201);
    const cred = created.body.data || created.body;
    assert.ok(cred.token && cred.username, 'credential returns token+username');
    const auth = 'Basic ' + Buffer.from(`${cred.username}:${cred.token}`).toString('base64');

    const wd = async (p, options = {}) => {
      const headers = { authorization: auth, ...(options.headers || {}) };
      return fetch(base + '/webdav' + p, { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    };
    const lock = async p => {
      const r = await wd(p, { method: 'LOCK', headers: { depth: '0', timeout: 'Second-600', 'content-type': 'application/xml' }, body: LOCK_XML });
      assert.equal(r.status, 201, `LOCK expected 201, got ${r.status}`);
      return r.headers.get('lock-token');
    };

    // Shared parent collection for all lock tests.
    assert.equal((await wd('/locks', { method: 'MKCOL' })).status, 201);

    // A. Locked resource: writes/delete/move without the token are refused; the token unlocks.
    assert.equal((await wd('/locks/f.txt', { method: 'PUT', body: 'v1' })).status, 201);
    const tokenA = await lock('/locks/f.txt');
    assert.ok(tokenA && /^<opaquelocktoken:[A-Za-z0-9._:-]{16,200}>$/.test(tokenA));
    const blockedPut = await wd('/locks/f.txt', { method: 'PUT', body: 'should not land' });
    assert.equal(blockedPut.status, 423, 'PUT under exclusive lock without token expected 423');
    assert.equal((await wd('/locks', { method: 'PROPFIND', headers: { depth: '1' } })).status, 207, 'PROPFIND stays allowed under lock');
    const ifHeader = { if: `(${tokenA})` };
    const unlockedPut = await wd('/locks/f.txt', { method: 'PUT', headers: ifHeader, body: 'v2' });
    assert.ok([201, 204].includes(unlockedPut.status), `PUT with If header expected 201/204, got ${unlockedPut.status}`);
    assert.equal((await (await wd('/locks/f.txt')).text()), 'v2', 'content updated while holding token');
    assert.equal((await wd('/locks/f.txt', { method: 'DELETE' })).status, 423, 'DELETE under lock without token expected 423');
    assert.equal((await wd('/locks/f.txt', { method: 'UNLOCK', headers: { 'lock-token': tokenA } })).status, 204);
    assert.equal((await wd('/locks/f.txt', { method: 'DELETE' })).status, 204, 'DELETE after UNLOCK expected 204');

    // B. MOVE of a locked source requires the token.
    assert.equal((await wd('/locks/b.txt', { method: 'PUT', body: 'bmove' })).status, 201);
    const tokenB = await lock('/locks/b.txt');
    assert.equal((await wd('/locks/b.txt', { method: 'MOVE', headers: { destination: '/webdav/locks/b2.txt' } })).status, 423);
    assert.equal((await wd('/locks/b.txt', { method: 'UNLOCK', headers: { 'lock-token': tokenB } })).status, 204);
    assert.equal((await wd('/locks/b.txt', { method: 'MOVE', headers: { destination: '/webdav/locks/b2.txt' } })).status, 201);
    assert.equal((await wd('/locks/b2.txt')).status, 200, 'MOVE destination readable after unlock');

    // C. Depth-infinity folder lock protects children; parent token unlocks.
    assert.equal((await wd('/locks/d1', { method: 'MKCOL' })).status, 201);
    const tokenC = await wd('/locks/d1', { method: 'LOCK', headers: { depth: 'infinity', timeout: 'Second-600', 'content-type': 'application/xml' }, body: LOCK_XML });
    assert.equal(tokenC.status, 201, 'folder LOCK expected 201');
    const tokenCVal = tokenC.headers.get('lock-token');
    assert.equal((await wd('/locks/d1/child.txt', { method: 'PUT', body: 'x' })).status, 423, 'child PUT under infinity lock without token expected 423');
    const childPut = await wd('/locks/d1/child.txt', { method: 'PUT', headers: { if: `(${tokenCVal})` }, body: 'child' });
    assert.ok([201, 204].includes(childPut.status), `child PUT with parent token expected 201/204, got ${childPut.status}`);
    assert.equal((await (await wd('/locks/d1/child.txt')).text()), 'child');

    // D. Expired locks are not enforced (expires_at pushed into the past).
    assert.equal((await wd('/locks/e.txt', { method: 'PUT', body: 'e1' })).status, 201);
    const tokenD = await lock('/locks/e.txt');
    db = new Database(path.join(data, 'dumpbox.db'));
    db.prepare('UPDATE webdav_locks SET created_at=?, expires_at=? WHERE user_id=(SELECT id FROM users WHERE username=?) ORDER BY id DESC LIMIT 1')
      .run(Date.now() - 60000, Date.now() - 1000, cred.username);
    assert.equal((await wd('/locks/e.txt', { method: 'PUT', body: 'e2' })).status, 204, 'PUT succeeded once the lock expired');
    assert.equal((await (await wd('/locks/e.txt')).text()), 'e2');

    // E. Quota-exceeded overwrite is rejected and leaves the original intact, with no temp leftovers.
    assert.equal((await wd('/locks/q.txt', { method: 'PUT', body: 'original-content' })).status, 201);
    db.prepare('UPDATE users SET quota_bytes=1024 WHERE username=?').run(cred.username);
    const before = db.prepare('SELECT size FROM files WHERE user_id=(SELECT id FROM users WHERE username=?) AND original_name=?')
      .get(cred.username, 'q.txt');
    const bigBody = 'x'.repeat(4096);
    const over = await wd('/locks/q.txt', { method: 'PUT', body: bigBody });
    assert.equal(over.status, 413, `quota-exceeded PUT expected 413, got ${over.status}`);
    assert.equal((await (await wd('/locks/q.txt')).text()), 'original-content', 'original file untouched after failed overwrite');
    const after = db.prepare('SELECT size FROM files WHERE user_id=(SELECT id FROM users WHERE username=?) AND original_name=?')
      .get(cred.username, 'q.txt');
    assert.equal(Number(after.size), Number(before.size), 'file size row unchanged after failed overwrite');
    const leftovers = fs.readdirSync(storage).filter(n => n.startsWith('.webdav-'));
    assert.deepEqual(leftovers, [], 'no .webdav- temp/backup files left after failed overwrite');
    const smallPut = await wd('/locks/r.txt', { method: 'PUT', body: 'small' });
    assert.ok([201, 204].includes(smallPut.status), `small PUT after quota failure expected 201/204, got ${smallPut.status}`);

    console.log('WebDAV lock tests passed: exclusive-lock enforcement (PUT/DELETE/MOVE), If-header unlock, depth-infinity child protection, expiry, quota-exceeded overwrite rollback.');
  } finally {
    try { if (db) db.close(); } catch {}
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(2000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    try { fs.chmodSync(path.join(storage, 'active', 'u1'), 0o700); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
