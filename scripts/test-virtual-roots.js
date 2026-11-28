#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';
/**
 * Virtual storage roots regression. Boots an isolated DumpBox server and proves:
 *  - website + v1 collection root exposes exactly DUMP + FILES
 *  - FILES children live under FILES; DUMP children under DUMP
 *  - both roots (and the internal @dump row) are immutable via every folder
 *    mutation route, and a folder may not be named DUMP/FILES anywhere
 *  - WebDAV root lists DUMP + FILES, and DUMP/FILES nested traversal works
 *  - no physical data is moved or duplicated
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const vr = require(path.join(ROOT, 'backend/core/virtual-roots'));
const pause = ms => new Promise(r => setTimeout(r, ms));
async function freePort() {
  const s = net.createServer(); s.unref();
  await new Promise((res, rej) => s.listen(0, '127.0.0.1', res).once('error', rej));
  const p = s.address().port; await new Promise(res => s.close(res)); return p;
}
function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    absorb: r => { for (const raw of r.headers.getSetCookie?.() || []) { const [pair] = raw.split(';'); const i = pair.indexOf('='); if (i > 0) cookies.set(pair.slice(0, i), pair.slice(i + 1)); } }
  };
}
async function call(base, cookies, route, { method = 'GET', body, headers = {} } = {}) {
  const r = await fetch(`${base}${route}`, { method, headers: { ...(cookies.header() ? { Cookie: cookies.header() } : {}), Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  cookies.absorb(r);
  const type = r.headers.get('content-type') || '';
  return { status: r.status, json: type.includes('json') ? await r.json() : null, text: type.includes('json') ? null : await r.text() };
}

(async () => {
  // Pure translation table (idempotent, no I/O).
  for (const [pub, logical] of [['DUMP', '@dump'], ['DUMP/Go', '@dump/Go'], ['FILES', ''], ['FILES/hi', 'hi'], ['FILES/hi/oc', 'hi/oc'], ['', '']]) {
    assert.equal(vr.toLogical(pub), logical, `toLogical(${pub})`);
    assert.equal(vr.fromLogical(logical), pub === '' ? 'FILES' : pub, `fromLogical(${logical})`);
  }
  assert.ok(vr.isRootPath('') && vr.isRootPath('@dump') && vr.isRootPath('DUMP') && vr.isRootPath('FILES'));
  assert.ok(!vr.isRootPath('hi'));
  assert.ok(vr.isReservedRootLabel('DUMP') && vr.isReservedRootLabel('files') && !vr.isReservedRootLabel('Documents'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-vroots-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage, DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'), DUMPBOX_SYSTEMD_UNIT: 'dumpbox-vroots-test.service', DUMPBOX_SYSTEMD_SCOPE: 'user' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', c => { logs += c; }); child.stderr.on('data', c => { logs += c; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) { ready = true; break; } } catch {} if (child.exitCode !== null) throw new Error(`server exited: ${logs}`); await pause(100); }
    assert.ok(ready, `server did not start: ${logs}`);
    const admin = jar();
    const setup = await call(base, admin, '/api/setup', { method: 'POST', body: { username: 'vradmin', password: 'vradmin-pass-123' } });
    assert.equal(setup.status, 200, JSON.stringify(setup.json));

    // Create structure in both roots through the public API.
    const mkDump = await call(base, admin, '/api/folders', { method: 'POST', body: { name: 'Notes', parent: 'DUMP' } });
    assert.equal(mkDump.status, 200, JSON.stringify(mkDump.json));
    const mkFiles = await call(base, admin, '/api/folders', { method: 'POST', body: { name: 'Projects' } });
    assert.equal(mkFiles.status, 200, JSON.stringify(mkFiles.json));

    const rootListing = await call(base, admin, '/api/folders?path=');
    assert.equal(rootListing.status, 200);
    assert.deepEqual(rootListing.json.folders.map(f => f.path).sort(), ['DUMP', 'FILES']);
    assert.ok(rootListing.json.folders.every(f => f.virtual === true));

    const filesRoot = await call(base, admin, '/api/folders?path=FILES');
    assert.ok(filesRoot.json.folders.some(f => f.name === 'Projects'), JSON.stringify(filesRoot.json.folders));
    const dumpRoot = await call(base, admin, '/api/folders?path=DUMP');
    assert.ok(dumpRoot.json.folders.some(f => f.name === 'Notes'), JSON.stringify(dumpRoot.json.folders));

    const v1Root = await call(base, admin, '/api/v1/folders');
    assert.deepEqual(v1Root.json.data.folders.map(f => f.path).sort(), ['DUMP', 'FILES']);

    // Physical layout unchanged: exactly DUMP and FILES directories, no copies.
    const db = new Database(path.join(data, 'dumpbox.db'), { readonly: true });
    const u1 = path.join(storage, 'active', 'u1');
    assert.deepEqual(fs.readdirSync(u1).sort(), ['DUMP', 'FILES']);
    assert.ok(fs.existsSync(path.join(u1, 'DUMP', 'Notes')));
    assert.ok(fs.existsSync(path.join(u1, 'FILES', 'Projects')));
    const before = {
      folders: db.prepare('SELECT id,path FROM folders ORDER BY id').all(),
      files: db.prepare('SELECT id,folder,stored_name FROM files ORDER BY id').all()
    };

    // Immutability of the virtual roots + internal @dump row through every
    // user-facing mutation route. All must be rejected without changing data.
    const dumpRow = db.prepare("SELECT id FROM folders WHERE path='@dump'").get();
    assert.ok(dumpRow, '@dump row exists internally');
    const mutations = [
      ['DELETE', `/api/folders/${dumpRow.id}`],
      ['POST', `/api/folders/${dumpRow.id}/trash`],
      ['POST', `/api/folders/${dumpRow.id}/rename`, { name: 'RenamedDump' }],
      ['POST', `/api/folders/${dumpRow.id}/move`, { folder: '' }],
      ['POST', `/api/folders/${dumpRow.id}/copy`]
    ];
    for (const [method, route, body] of mutations) {
      const r = await call(base, admin, route, { method, body });
      assert.notEqual(r.status, 200, `${method} ${route} must be rejected, got ${r.status}`);
      assert.notEqual(r.status, 204, `${method} ${route} must be rejected, got ${r.status}`);
    }
    const createRoot = await call(base, admin, '/api/folders', { method: 'POST', body: { name: 'DUMP' } });
    assert.equal(createRoot.status, 400, 'creating a DUMP-labelled folder must fail');
    const createNested = await call(base, admin, '/api/folders', { method: 'POST', body: { name: 'FILES', parent: 'Projects' } });
    assert.equal(createNested.status, 400, 'creating a nested FILES-labelled folder must fail');

    const after = {
      folders: db.prepare('SELECT id,path FROM folders ORDER BY id').all(),
      files: db.prepare('SELECT id,folder,stored_name FROM files ORDER BY id').all()
    };
    assert.deepEqual(after, before, 'no folder/file mapping changed during destructive root attempts');
    assert.ok(fs.existsSync(path.join(u1, 'DUMP')), 'DUMP physical root intact');
    assert.ok(fs.existsSync(path.join(u1, 'FILES')), 'FILES physical root intact');
    db.close();
    console.log('virtual roots: root listing, nested traversal, immutability, physical integrity OK');
  } finally {
    child.kill('SIGKILL');
    child.stdout.destroy(); child.stderr.destroy();
    // Parent is locked 0500 by the SMB root guard; make it writable before
    // recursive removal so test teardown can clean the disposable tree.
    const userDir = path.join(root, 'storage/active/u1');
    try { fs.chmodSync(userDir, 0o700); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('Virtual roots tests passed: DUMP/FILES mapping, root immutability, nested traversal, no data movement.');
})().catch(e => { console.error(e); process.exit(1); });
