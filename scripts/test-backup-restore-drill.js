#!/usr/bin/env node
// D13 — full backup/restore recovery drill on a disposable instance pair.
// Proves: backup created by DumpBox restores an independent working instance
// (DB, files, ownership, metadata, trash, shares, notes, quotas) and that
// failure cases are detected without destroying the target.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const yauzl = require('yauzl');

const ROOT = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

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
    cookie: () => cookie,
    setCookie(c) { cookie = c; },
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) {
        headers.Origin = base;
      }
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, {
        method, headers, body: json !== undefined ? JSON.stringify(json) : init.body,
        signal: AbortSignal.timeout(20000)
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const buf = Buffer.from(await response.arrayBuffer());
      const text = buf.toString('utf8');
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text, raw: buf };
    },
    async upload(files, folder) {
      const form = new FormData();
      for (const f of files) form.append('files', new Blob([f.buf]), f.name);
      if (folder !== undefined) form.append('folder', folder);
      const response = await fetch(base + '/api/upload', {
        method: 'POST', headers: { ...(cookie ? { cookie } : {}), Origin: base },
        body: form, signal: AbortSignal.timeout(20000)
      });
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text };
    }
  };
}

async function boot(dirs, invocationId) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1',
    DUMPBOX_DATA_DIR: dirs.data, DUMPBOX_STORAGE_DIR: dirs.storage,
    DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') };
  if (invocationId) env.INVOCATION_ID = invocationId;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += String(d); });
  const client = makeClient(`http://127.0.0.1:${port}`);
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    await pause(250);
    try { const r = await client.request('GET', '/api/v1/session'); up = r.status === 200; } catch {}
  }
  assert.ok(up, `instance did not boot: ${stderr.slice(0, 400)}`);
  return { child, client, port, stderr: () => stderr };
}

async function stop(child) {
  if (child.exitCode !== null) return child.exitCode;
  child.kill('SIGTERM');
  return new Promise(resolve => {
    const to = setTimeout(() => { child.kill('SIGKILL'); resolve('killed'); }, 5000);
    child.once('exit', code => { clearTimeout(to); resolve(code); });
  });
}

function zipList(bufOrPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(bufOrPath instanceof Buffer ? Buffer.from(bufOrPath) : bufOrPath, { lazyEntries: true }, (err, zipfile) => {
      if (err) return reject(err);
      const entries = [];
      zipfile.on('entry', entry => { entries.push(entry); zipfile.readEntry(); });
      zipfile.on('end', () => resolve(entries));
      zipfile.on('error', reject);
      zipfile.readEntry();
    });
  });
}

function zipEntryStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      resolve(stream);
    });
  });
}

async function hashZipEntry(zipfile, entry) {
  const stream = await zipEntryStream(zipfile, entry);
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function validateManifestAndChecksums(backupPath) {
  const zipfile = await new Promise((resolve, reject) => {
    yauzl.open(backupPath, { lazyEntries: true }, (err, zf) => err ? reject(err) : resolve(zf));
  });
  const hashes = new Map();
  try {
    await new Promise((resolve, reject) => {
      zipfile.on('entry', entry => {
        hashes.set(entry.fileName, hashZipEntry(zipfile, entry));
        zipfile.readEntry();
      });
      zipfile.on('end', resolve);
      zipfile.on('error', reject);
      zipfile.readEntry();
    });
    const manifestTextUnused = null; // (manifest content re-opened below after close)
    // The manifest text is captured while entries stream (see hash capture
    // above); instead re-open the zip to read the manifest content.
    const manifestBuf = await new Promise((resolve, reject) => {
      yauzl.open(backupPath, { lazyEntries: true }, (err, zf2) => {
        if (err) return reject(err);
        zf2.on('entry', entry => {
          if (entry.fileName !== 'manifest.json') { zf2.readEntry(); return; }
          zf2.openReadStream(entry, (e, s) => {
            if (e) return reject(e);
            const chunks = [];
            s.on('data', c => chunks.push(c));
            s.on('end', () => resolve(Buffer.concat(chunks)));
            s.on('error', reject);
          });
        });
        zf2.on('error', reject);
        zf2.readEntry();
      });
    });
    const manifest = JSON.parse(manifestBuf.toString('utf8'));
    assert.equal(manifest.product, 'DumpBox');
    assert.equal(manifest.formatVersion, 1);
    assert.ok(manifest.integrity && Array.isArray(manifest.integrity.files) && manifest.integrity.files.length > 0);
    const expectedByPath = new Map(manifest.integrity.files.map(f => [f.path, f.sha256]));
    for (const [name, hashPromise] of hashes) {
      if (name === 'manifest.json' || name.endsWith('/')) continue;
      assert.ok(expectedByPath.has(name), `payload ${name} not covered by integrity manifest`);
      const actual = await hashPromise;
      assert.equal(actual, expectedByPath.get(name), `checksum mismatch for ${name}`);
    }
    for (const name of expectedByPath.keys()) {
      assert.ok(hashes.has(name), `integrity path ${name} missing from archive`);
    }
    return manifest;
  } finally {
    zipfile.close();
  }
}

async function readZipAsBuffer(backupPath) {
  return fsp.readFile(backupPath);
}

// ---- synthetic dataset ----
async function createDataset(src) {
  const { client } = src;
  const setup = await client.request('POST', '/api/setup', { username: 'd13admin', password: 'D13Admin!x' });
  assert.equal(setup.status, 200, `setup failed: ${setup.text}`);
  for (const [username, password] of [['alice', 'AlicePass!1'], ['bob', 'BobPass!2']]) {
    const r = await client.request('POST', '/api/admin/users', { username, password, quotaGb: 5 });
    assert.equal(r.status, 200, `create user ${username} failed: ${r.text}`);
  }
  await client.request('PATCH', '/api/admin/users/2', { quotaGb: 2 }); // alice id=2

  const alice = makeClient(src.base);
  assert.equal((await alice.request('POST', '/api/login', { username: 'alice', password: 'AlicePass!1' })).status, 200);
  const bob = makeClient(src.base);
  assert.equal((await bob.request('POST', '/api/login', { username: 'bob', password: 'BobPass!2' })).status, 200);

  const expect = { files: [], trash: [], shareToken: null, note: null, aliceQuotaGb: 2 };
  const aliceUploads = [
    { name: 'a1.bin', buf: crypto.randomBytes(4096) },
    { name: 'empty.txt', buf: Buffer.alloc(0) },
    { name: 'фото λ.jpg', buf: Buffer.from('unicode-content-фотоλ') },
    { name: 'shared.txt', buf: Buffer.from('ALICE-VERSION-of-shared') },
  ];
  const ares = await alice.upload(aliceUploads, 'Photos/Safari');
  assert.equal(ares.status, 200, `alice upload failed: ${ares.text}`);
  let aList = (await alice.request('GET', '/api/files')).body;
  if (!Array.isArray(aList)) aList = aList.files || [];
  for (const id of ares.body.ids) {
    const f = aList.find(r => Number(r.id) === Number(id));
    assert.ok(f, `uploaded alice file ${id} missing from list`);
    expect.files.push({ id, name: f.original_name || f.name, folder: f.folder, size: Number(f.size),
      sha256: sha256(aliceUploads.find(u => u.name === (f.original_name || f.name)).buf) });
  }

  const bobUploads = [{ name: 'shared.txt', buf: Buffer.from('BOB-VERSION-of-shared') }, { name: 'bob-notes.md', buf: Buffer.from('# bob') }];
  const bres = await bob.upload(bobUploads, 'Docs');
  assert.equal(bres.status, 200, `bob upload failed: ${bres.text}`);
  let bList = (await bob.request('GET', '/api/files')).body;
  if (!Array.isArray(bList)) bList = bList.files || [];
  for (const id of bres.body.ids) {
    const f = bList.find(r => Number(r.id) === Number(id));
    assert.ok(f, `uploaded bob file ${id} missing from list`);
    expect.files.push({ id, name: f.original_name || f.name, folder: f.folder, size: Number(f.size),
      sha256: sha256(bobUploads.find(u => u.name === (f.original_name || f.name)).buf) });
  }

  // Trash entry.
  const trashUpload = await alice.upload([{ name: 'trashme.txt', buf: Buffer.from('to-be-trashed') }], '');
  const trashId = trashUpload.body.ids[0];
  const trashRes = await alice.request('POST', `/api/files/${trashId}/trash`);
  assert.equal(trashRes.status, 200, `trash failed: ${trashRes.text}`);
  expect.trash.push(trashId);

  // Share (alice → link on a1.bin).
  const a1 = expect.files.find(f => f.name === 'a1.bin');
  const shareRes = await alice.request('POST', '/api/shares', { fileId: a1.id, expiresIn: 3600 });
  assert.equal(shareRes.status, 200, `share failed: ${shareRes.text}`);
  expect.shareToken = shareRes.body.share.token;

  // Note.
  const noteRes = await alice.request('POST', '/api/notes', { title: 'D13 note', body: 'backup drill note body' });
  assert.equal(noteRes.status, 201, `note failed: ${noteRes.text}`);
  expect.note = { id: noteRes.body.note.id, title: 'D13 note', body: 'backup drill note body' };

  return expect;
}

async function verifyRestored(tgt, expect, srcArtifacts) {
  const { client } = tgt;
  const alice = makeClient(tgt.base);
  assert.equal((await alice.request('POST', '/api/login', { username: 'alice', password: 'AlicePass!1' })).status, 200);
  const bob = makeClient(tgt.base);
  assert.equal((await bob.request('POST', '/api/login', { username: 'bob', password: 'BobPass!2' })).status, 200);

  // File rows recovered (ids preserved from DB snapshot).
  const list = await alice.request('GET', '/api/files');
  assert.equal(list.status, 200);
  const rows = Array.isArray(list.body) ? list.body : (list.body.files || []);
  for (const exp of expect.files) {
    const owner = exp.folder === 'Docs' ? bob : alice;
    const rowsOwned = (await owner.request('GET', '/api/files')).body;
    const owned = Array.isArray(rowsOwned) ? rowsOwned : (rowsOwned.files || []);
    const row = owned.find(f => (f.original_name || f.name) === exp.name && f.folder === exp.folder);
    assert.ok(row, `restored file ${exp.name} (${exp.id}) missing from ${owner === bob ? 'bob' : 'alice'} list`);
    assert.equal(Number(row.id), Number(exp.id));
    assert.equal(Number(row.size), exp.size);
    const dl = await owner.request('GET', `/api/files/${row.id}/download`);
    assert.equal(dl.status, 200, `download ${exp.name} status ${dl.status}`);
    assert.equal(sha256(dl.raw), exp.sha256, `download hash mismatch for ${exp.name}`);
  }

  // Trash entry present and restorable.
  const trashList = await alice.request('GET', '/api/files?trash=1');
  assert.equal(trashList.status, 200);
  const trashRows = Array.isArray(trashList.body) ? trashList.body : (trashList.body.files || []);
  assert.ok(trashRows.some(f => Number(f.id) === Number(expect.trash[0])), 'trashed file missing after restore');
  const restoreTrash = await alice.request('POST', `/api/files/${expect.trash[0]}/restore`);
  assert.equal(restoreTrash.status, 200, `trash restore failed: ${restoreTrash.text}`);

  // Share link still serves the original bytes.
  const pub = await makeClient(tgt.base).request('GET', `/api/public/share/${expect.shareToken}`);
  assert.equal(pub.status, 200, `share link not active after restore: ${pub.text}`);
  const pubDl = await alice.request('GET', `/api/public/share/${expect.shareToken}/download`);
  assert.equal(pubDl.status, 200);
  const a1 = expect.files.find(f => f.name === 'a1.bin');
  assert.equal(sha256(pubDl.raw), a1.sha256);

  // Note recovered.
  const note = await alice.request('GET', `/api/notes/${expect.note.id}`);
  assert.equal(note.status, 200);
  assert.equal(note.body.note.title, expect.note.title);
  assert.equal(note.body.note.body, expect.note.body);

  // Quota persisted.
  const adminLogin = await client.request('POST', '/api/login', { username: 'd13admin', password: 'D13Admin!x' });
  assert.equal(adminLogin.status, 200, `admin login on restored instance failed: ${adminLogin.text}`);
  const users = await client.request('GET', '/api/admin/users');
  assert.equal(users.status, 200);
  const aliceRow = (users.body.users || []).find(u => u.username === 'alice');
  assert.ok(aliceRow, 'alice missing from admin users');
  assert.equal(Number(aliceRow.quotaBytes), expect.aliceQuotaGb * 1024 ** 3);

  // SQLite integrity.
  const dbPath = path.join(tgt.dirs.data, 'dumpbox.db');
  const db = new Database(dbPath, { readonly: true });
  const integrity = db.pragma('integrity_check');
  assert.deepEqual(integrity, [{ integrity_check: 'ok' }]);
  const fk = db.pragma('foreign_key_check');
  assert.deepEqual(fk, []);
  // Snapshot rows survive (migration ledger).
  const version = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v;
  assert.ok(Number(version) >= 29, `schema migration ledger version ${version}`);
  db.close();

  // Marker consumed; no stale journal.
  assert.ok(!fs.existsSync(path.join(tgt.dirs.data, 'pending-restore.json')), 'pending-restore marker still present after successful restore');

  // Independence: source artifacts untouched on disk (checksums of live files).
  for (const [rel, expected] of Object.entries(srcArtifacts)) {
    const actual = sha256(fs.readFileSync(path.join(ROOT, rel)));
    assert.equal(actual, expected, `source artifact ${rel} changed during the drill`);
  }
}

async function spawnPythonEvilZip(zipPath, entries) {
  const code = `
import zipfile, sys, json
out, spec = sys.argv[1], json.loads(sys.argv[2])
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for e in spec:
        z.writestr(e['name'], e.get('data', '').encode())
`;
  await new Promise((resolve, reject) => {
    const p = spawn('python3', ['-c', code, zipPath, JSON.stringify(entries)]);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`python3 zip failed (${code})`)));
    p.on('error', reject);
  });
}

async function failureScenarios(root) {
  const results = [];
  const runCase = async (name, fn) => {
    try { await fn(); results.push({ name, pass: true }); }
    catch (error) { results.push({ name, pass: false, error: error.message }); }
  };

  await runCase('corrupt zip rejected without touching target', async () => {
    const d = path.join(root, 'case-corrupt');
    fs.mkdirSync(d, { recursive: true });
    const inst = await boot({ data: path.join(d, 'data'), storage: path.join(d, 'storage') }, 'drill-d13');
    try {
      const setupDone = await inst.client.request('POST', '/api/setup', { username: 'admin', password: 'Admin123!' });
      assert.equal(setupDone.status, 200);
      const bad = Buffer.alloc(1024, 7);
      const r = await inst.client.request('POST', '/api/admin/restore', undefined, { body: (() => { const f = new FormData(); f.append('backup', new Blob([bad]), 'bad.zip'); return f; })(), headers: { Origin: inst.base } });
      assert.equal(r.status, 400, `corrupt zip should be rejected (got ${r.status})`);
      assert.ok(!fs.existsSync(path.join(d, 'data', 'pending-restore.json')), 'no marker written for corrupt backup');
      const health = await inst.client.request('GET', '/api/v1/session');
      assert.equal(health.status, 200, 'instance must stay healthy after rejected restore');
    } finally { await stop(inst.child); }
  });

  await runCase('traversal entries rejected', async () => {
    const d = path.join(root, 'case-traversal');
    fs.mkdirSync(d, { recursive: true });
    const inst = await boot({ data: path.join(d, 'data'), storage: path.join(d, 'storage') }, 'drill-d13');
    try {
      await inst.client.request('POST', '/api/setup', { username: 'admin', password: 'Admin123!' });
      const evilZip = path.join(d, 'evil.zip');
      await spawnPythonEvilZip(evilZip, [
        { name: 'storage/' }, { name: 'data/dumpbox.db', data: 'x' },
        { name: '../escape.txt', data: 'bad' },
        { name: 'manifest.json', data: JSON.stringify({ product: 'DumpBox', formatVersion: 1 }) },
      ]);
      const r = await inst.client.request('POST', '/api/admin/restore', undefined, { body: (() => { const f = new FormData(); f.append('backup', new Blob([fs.readFileSync(evilZip)]), 'evil.zip'); return f; })(), headers: { Origin: inst.base } });
      assert.equal(r.status, 400, `traversal zip should be rejected (got ${r.status})`);
      assert.ok(!fs.existsSync(path.join(d, 'data', 'pending-restore.json')));
      assert.ok(!fs.existsSync(path.join(ROOT, 'escape.txt')), 'traversal must not write outside the staging root');
    } finally { await stop(inst.child); }
  });

  await runCase('missing required data rejected', async () => {
    const d = path.join(root, 'case-missing');
    fs.mkdirSync(d, { recursive: true });
    const inst = await boot({ data: path.join(d, 'data'), storage: path.join(d, 'storage') }, 'drill-d13');
    try {
      await inst.client.request('POST', '/api/setup', { username: 'admin', password: 'Admin123!' });
      const zipPath = path.join(d, 'missing.zip');
      await spawnPythonEvilZip(zipPath, [
        { name: 'storage/' }, { name: 'data/server-settings.json', data: '{}' },
        { name: 'manifest.json', data: JSON.stringify({ product: 'DumpBox', formatVersion: 1 }) },
      ]);
      const r = await inst.client.request('POST', '/api/admin/restore', undefined, { body: (() => { const f = new FormData(); f.append('backup', new Blob([fs.readFileSync(zipPath)]), 'missing.zip'); return f; })(), headers: { Origin: inst.base } });
      assert.equal(r.status, 400, `missing-db zip should be rejected (got ${r.status})`);
    } finally { await stop(inst.child); }
  });

  await runCase('invalid manifest rejected', async () => {
    const d = path.join(root, 'case-manifest');
    fs.mkdirSync(d, { recursive: true });
    const inst = await boot({ data: path.join(d, 'data'), storage: path.join(d, 'storage') }, 'drill-d13');
    try {
      await inst.client.request('POST', '/api/setup', { username: 'admin', password: 'Admin123!' });
      const zipPath = path.join(d, 'badmanifest.zip');
      await spawnPythonEvilZip(zipPath, [
        { name: 'storage/' }, { name: 'data/dumpbox.db', data: 'x' },
        { name: 'data/server-settings.json', data: '{}' },
        { name: 'manifest.json', data: JSON.stringify({ product: 'Other', formatVersion: 1 }) },
      ]);
      const r = await inst.client.request('POST', '/api/admin/restore', undefined, { body: (() => { const f = new FormData(); f.append('backup', new Blob([fs.readFileSync(zipPath)]), 'badmanifest.zip'); return f; })(), headers: { Origin: inst.base } });
      assert.equal(r.status, 400, `bad-manifest zip should be rejected (got ${r.status})`);
    } finally { await stop(inst.child); }
  });

  await runCase('restore into non-empty target preserves existing data', async () => {
    const d = path.join(root, 'case-nonempty');
    fs.mkdirSync(d, { recursive: true });
    const storageDir = path.join(d, 'storage');
    const dataDir = path.join(d, 'data');
    fs.mkdirSync(storageDir, { recursive: true });
    // Authorise one-time initialisation while storage is genuinely empty, then
    // add a pre-existing user file after the DB and managed roots exist.
    require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir, storageDir });
    const inst = await boot({ data: dataDir, storage: storageDir }, 'drill-d13');
    try {
      const setupDone = await inst.client.request('POST', '/api/setup', { username: 'admin', password: 'Admin123!' });
      assert.equal(setupDone.status, 200);
      fs.writeFileSync(path.join(storageDir, 'keepme.txt'), 'preexisting-user-data');
      // Upload one file through the app so the backup contains real data.
      const up = await inst.client.upload([{ name: 'keep.bin', buf: Buffer.from('payload') }], '');
      assert.equal(up.status, 200);
      const backup = await inst.client.request('GET', '/api/admin/backup');
      assert.equal(backup.status, 200);
      const zipPath = path.join(d, 'backup.zip');
      fs.writeFileSync(zipPath, backup.raw);
      const r = await inst.client.request('POST', '/api/admin/restore', undefined, { body: (() => { const f = new FormData(); f.append('backup', new Blob([backup.raw]), 'backup.zip'); return f; })(), headers: { Origin: inst.base } });
      assert.equal(r.status, 202, `restore into non-empty target failed (got ${r.status})`);
      await stop(inst.child); // process self-exits after 202; also stop cleanly
      const inst2 = await boot({ data: dataDir, storage: storageDir }, 'drill-d13');
      try {
        // Restored instance must be healthy and include both the backup data and
        // the pre-existing file preserved in the rollback location.
        const session = await inst2.client.request('GET', '/api/v1/session');
        assert.equal(session.status, 200);
        const rollbackDirs = fs.readdirSync(path.dirname(storageDir)).filter(n => n.startsWith(path.basename(storageDir) + '.before-restore-'));
        assert.ok(rollbackDirs.length === 1, `expected one rollback dir, got ${rollbackDirs.join(',')}`);
        const rb = path.join(path.dirname(storageDir), rollbackDirs[0]);
        assert.ok(fs.existsSync(path.join(rb, 'keepme.txt')), 'pre-existing file must be preserved in rollback location');
        assert.equal(fs.readFileSync(path.join(rb, 'keepme.txt'), 'utf8'), 'preexisting-user-data');
      } finally { await stop(inst2.child); }
    } finally { if (inst.child.exitCode === null) await stop(inst.child); }
  });

  return results;
}

(async () => {
  const tmpBase = process.env.DUMPBOX_TEST_TMP_BASE || os.tmpdir();
  const root = fs.mkdtempSync(path.join(tmpBase, 'dumpbox-d13-'));
  const dirs = {
    src: { data: path.join(root, 'src-data'), storage: path.join(root, 'src-storage') },
    tgt: { data: path.join(root, 'tgt-data'), storage: path.join(root, 'tgt-storage') },
  };
  for (const d of Object.values(dirs)) for (const sub of Object.values(d)) fs.mkdirSync(sub, { recursive: true });
  const artifacts = path.join(root, 'artifacts'); fs.mkdirSync(artifacts);
  try {
    console.log('D13: booting source instance…');
    const src = await boot(dirs.src); src.base = `http://127.0.0.1:${src.port}`;
    console.log('D13: creating synthetic dataset…');
    const expect = await createDataset(src);

    // Record source artifacts for independence check.
    const srcArtifacts = {};
    for (const [rel, file] of [
      ['backend/core/backup-archive.js', 'backend/core/backup-archive.js'],
      ['backend/core/pending-restore.js', 'backend/core/pending-restore.js'],
    ]) srcArtifacts[rel] = sha256(fs.readFileSync(path.join(ROOT, file)));

    const backup = await src.client.request('GET', '/api/admin/backup');
    assert.equal(backup.status, 200, `backup failed: ${backup.text}`);
    console.log('D13: backup fetched, validating manifest + checksums…');
    const backupPath = path.join(artifacts, 'backup.zip');
    fs.writeFileSync(backupPath, backup.raw);
    const manifest = await validateManifestAndChecksums(backupPath);
    assert.ok(manifest.integrity.files.length >= 5, `expected >=5 payload entries, got ${manifest.integrity.files.length}`);
    await stop(src.child);
    console.log('D13: source stopped; booting restore target…');

    // Restore target instance (isolated config, fresh dirs).
    const tgt = await boot(dirs.tgt, 'drill-d13'); tgt.base = `http://127.0.0.1:${tgt.port}`; tgt.dirs = dirs.tgt;
    try {
      const setupDone = await tgt.client.request('POST', '/api/setup', { username: 'd13admin', password: 'D13Admin!x' });
      assert.equal(setupDone.status, 200);
      const restoreRes = await tgt.client.request('POST', '/api/admin/restore', undefined, {
        body: (() => { const f = new FormData(); f.append('backup', new Blob([backup.raw]), 'backup.zip'); return f; })(),
        headers: { Origin: tgt.base },
      });
      assert.equal(restoreRes.status, 202, `restore rejected: ${restoreRes.text}`);
      // Instance self-exits shortly after 202 to apply the restore.
      const exitCode = await stop(tgt.child);
      assert.ok(exitCode !== 0, `restore instance should exit non-zero after scheduling restart (got ${exitCode})`);
    } finally { if (tgt.child.exitCode === null) await stop(tgt.child); }

    console.log('D13: relaunching restored instance…');
    // Phase 1 storage gate requires all three managed roots; pending-restore
    // must recreate them from the restore marker, not the test fixture.
    const tgt2 = await boot(dirs.tgt, 'drill-d13'); tgt2.base = `http://127.0.0.1:${tgt2.port}`; tgt2.dirs = dirs.tgt;
    try {
      await verifyRestored(tgt2, expect, srcArtifacts);
    } finally { await stop(tgt2.child); }

    // Failure scenarios on separate disposable instances.
    console.log('D13: running failure scenarios…');
    const failures = await failureScenarios(root);
    const failed = failures.filter(f => !f.pass);
    if (failed.length) {
      for (const f of failed) console.error(`FAIL ${f.name}: ${f.error}`);
      throw new Error(`${failed.length} failure scenario(s) failed`);
    }
    console.log(`D13 drill passed: backup manifest+checksums verified, restored instance verified, ${failures.length} failure scenarios handled.`);
    console.log(`Dataset: ${expect.files.length} files, ${expect.trash.length} trashed, 1 share, 1 note; integrity_check ok; FK check empty; migration ledger v≥29.`);
  } finally {
    // Leave artifacts only in /tmp; clean up the whole fixture root.
    // Storage subtrees are intentionally 0500, so make them removable first.
    try { require('node:child_process').execFileSync('chmod', ['-R', 'u+rwX', root]); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exit(1); });
