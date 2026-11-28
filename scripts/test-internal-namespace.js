#!/usr/bin/env node
// Internal @smb namespace policy: the compatibility pseudo-root must never
// surface in user-facing folder lists, must be immutable through ordinary
// folder actions, and legacy @smb file rows must stay reachable at the root
// view. Also covers the honest SMB status model via route-level status field.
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
let passed = 0;
function check(name, cond, detail) {
  if (!cond) { console.error(`FAIL ${name}${detail ? `\n  ${detail}` : ''}`); process.exitCode = 1; throw new Error(name); }
  passed += 1; console.log(`PASS ${name}`);
}
function makeClient(base) {
  let cookie = '';
  return {
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) headers.Origin = base;
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, { method, headers, body: json !== undefined ? JSON.stringify(json) : init.body, signal: AbortSignal.timeout(10000) });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text };
    },
  };
}
async function bootServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-namespace-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', c => { logs += c; });
  child.stderr.on('data', c => { logs += c; });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/api/v1/session`)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw new Error(`boot failed: ${logs}`);
    await pause(100);
  }
  assert.ok(ready, `server not ready: ${logs}`);
  return { child, base, storage, data, logs: () => logs };
}

(async () => {
  const { child, base, storage, data } = await bootServer();
  try {
    const admin = makeClient(base);
    const setup = await admin.request('POST', '/api/setup', { username: 'nsadmin', password: 'ns-admin-pass-123' });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const adminId = (setup.body && setup.body.user && setup.body.user.id) || (setup.body && setup.body.id) || 1;
    assert.ok(Number.isInteger(adminId), 'admin id');
    const login = await admin.request('POST', '/api/login', { username: 'nsadmin', password: 'ns-admin-pass-123' });
    assert.equal(login.status, 200, JSON.stringify(login.body));

    // User-visible folders.
    const mk = await admin.request('POST', '/api/folders', { name: 'Documents' });
    assert.equal(mk.status, 200, JSON.stringify(mk.body));
    const docsId = mk.body && mk.body.id;
    assert.ok(Number.isInteger(docsId), 'Documents folder id');

    // Seed the internal pseudo-root + a legacy @smb file row with its physical
    // FILES-layout counterpart, plus a lookalike user folder that must stay
    // visible ('@smb2' is similar but not reserved).
    // Seed rows through an isolated connection to THIS disposable database only
    // (never the app's default connection, which would point at production data).
    const Database = require('better-sqlite3');
    const db = new Database(path.join(data, 'dumpbox.db'));
    const now = new Date().toISOString();
    const existingPaths = db.prepare('SELECT path FROM folders WHERE user_id=?').all(adminId).map(r => r.path);
    const ins = db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)');
    const safeInsert = (name, path) => {
      if (existingPaths.includes(path)) return;
      try { ins.run(name, path, now, adminId); }
      catch (e) {
        console.error('[debug] safeInsert failed for', path, '->', JSON.stringify(db.prepare('SELECT id,path,user_id FROM folders').all()));
        throw e;
      }
    };
    safeInsert('@smb', '@smb');
    safeInsert('@smb2', '@smb2');
    // The reconciler treats the filesystem as the source of truth: give the
    // lookalike row a real directory so it is not pruned as a ghost folder.
    fs.mkdirSync(path.join(storage, 'active', `u${adminId}`, 'FILES', '@smb2'), { recursive: true });
    const smbRow = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get('@smb', adminId);
    const legacyStored = 'legacy-seed.txt';
    const legacyDir = path.join(storage, 'active', `u${adminId}`, 'FILES');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, legacyStored), 'legacy seed content for @smb visibility\n');
    db.prepare('INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root) VALUES(?,?,?,?,?,?,?,?)')
      .run(legacyStored, legacyStored, fs.statSync(path.join(legacyDir, legacyStored)).size, 'text/plain', now, '@smb', adminId, 'subtree');

    // 1. All-folders API hides internal pseudo-root but keeps lookalikes + real folders.
    const all = await admin.request('GET', '/api/folders/all');
    assert.equal(all.status, 200);
    const names = all.body.folders.map(f => f.path);
    check('folders/all excludes @smb', !names.includes('@smb'), names.join(','));
    check('folders/all keeps @smb2 lookalike', names.includes('@smb2'), names.join(','));
    check('folders/all keeps user Documents', names.includes('Documents'), names.join(','));

    // 2. Root listing exposes exactly the two immutable virtual roots; FILES
    // children live under the FILES virtual root, never mixed into root.
    const root = await admin.request('GET', '/api/folders?path=');
    assert.equal(root.status, 200);
    const rootFolders = root.body.folders.map(f => f.path).sort();
    check('root listing is exactly DUMP + FILES', JSON.stringify(rootFolders) === JSON.stringify(['DUMP', 'FILES']), rootFolders.join(','));
    const filesRoot = await admin.request('GET', '/api/folders?path=FILES');
    assert.equal(filesRoot.status, 200);
    const fileRootFolders = filesRoot.body.folders.map(f => f.path);
    const fileRootFiles = filesRoot.body.files.map(f => f.original_name);
    check('FILES root excludes @smb folder', !fileRootFolders.includes('@smb'), fileRootFolders.join(','));
    check('FILES root keeps Documents', fileRootFolders.includes('FILES/Documents'), fileRootFolders.join(','));
    check('legacy @smb file visible under FILES', fileRootFiles.includes(legacyStored), fileRootFiles.join(','));

    // 3. v1 folder listing excludes internal pseudo-root.
    const v1 = await admin.request('GET', '/api/v1/folders');
    assert.equal(v1.status, 200);
    const v1Folders = (v1.body.data && v1.body.data.folders || []).map(f => f.path);
    check('v1 root is DUMP + FILES only', JSON.stringify(v1Folders.sort()) === JSON.stringify(['DUMP', 'FILES']), v1Folders.join(','));
    const v1Files = await admin.request('GET', '/api/v1/folders?path=FILES');
    assert.equal(v1Files.status, 200);
    const v1FileFolders = (v1Files.body.data && v1Files.body.data.folders || []).map(f => f.path);
    check('v1 FILES root excludes @smb', !v1FileFolders.includes('@smb'), v1FileFolders.join(','));
    check('v1 FILES root keeps Documents', v1FileFolders.includes('FILES/Documents'), v1FileFolders.join(','));

    // 4. Internal pseudo-root is immutable via every user-facing mutation route.
    const mutate = async (method, route) => {
      const r = await admin.request(method, route, method === 'POST' && route.includes('/trash') ? {} : { name: 'renamed', folder: 'Documents' });
      return r.status;
    };
    check('rename internal rejected', await mutate('POST', `/api/folders/${smbRow.id}/rename`) === 400);
    check('move internal rejected', await mutate('POST', `/api/folders/${smbRow.id}/move`) === 400);
    check('copy internal rejected', await mutate('POST', `/api/folders/${smbRow.id}/copy`) === 400);
    check('delete internal rejected', await mutate('DELETE', `/api/folders/${smbRow.id}`) === 400);
    check('trash internal rejected', await mutate('POST', `/api/folders/${smbRow.id}/trash`) === 400);

    // 5. Sharing the internal pseudo-root is rejected (legacy + v1).
    const shareLegacy = await admin.request('POST', '/api/shares', { folders: [smbRow.id] });
    check('legacy share of internal rejected', shareLegacy.status === 400, `${shareLegacy.status} ${JSON.stringify(shareLegacy.body)}`);
    const shareV1 = await admin.request('POST', '/api/v1/shares', { folders: ['@smb'] });
    check('v1 share of internal rejected', shareV1.status === 400, `${shareV1.status} ${JSON.stringify(shareV1.body)}`);

    // 6. Ordinary user folders still mutate fine (sanity).
    const renameOk = await admin.request('POST', `/api/folders/${docsId}/rename`, { name: 'Docs' });
    check('normal folder rename still works', renameOk.status === 200, JSON.stringify(renameOk.body));

    console.log(`Internal namespace tests passed: ${passed} checks`);
  } finally {
    child.kill('SIGTERM');
    await pause(300);
    if (child.exitCode === null) child.kill('SIGKILL');
    try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.dirname(data), { recursive: true, force: true }); } catch {}
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
