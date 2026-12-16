'use strict';
// Regression tests for the SMB virtual-name view (v1.1.2).
// Run: node --test backend/test/
// Covers the 15 acceptance scenarios for SMB <-> website consistency.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createSmbView, MARKER, assertSameDevice } = require('../core/smb-view');
const { createManagedFileStore } = require('../core/managed-file-store');
const { createFileLifecycle } = require('../core/file-lifecycle');
const { relPathForRow, ensureUserSubtree } = require('../core/storage-ownership');

function makeEnv(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smbview-test-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const activeRoot = path.join(tmp, 'storage');
  const trashRoot = path.join(tmp, 'trash');
  const viewRoot = path.join(tmp, 'view');
  for (const dir of [activeRoot, trashRoot, viewRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(viewRoot, MARKER), 'DumpBox SMB virtual-name view\n', { mode: 0o600 });

  const db = new Database(path.join(tmp, 'test.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, quota_bytes INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      original_name TEXT NOT NULL, stored_name TEXT NOT NULL, size INTEGER NOT NULL,
      mime TEXT, created_at TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '',
      storage_root TEXT NOT NULL DEFAULT 'subtree', trashed_at TEXT
    );
    CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, path TEXT, created_at TEXT, user_id INTEGER);
    CREATE TABLE quota_reservations (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, operation TEXT NOT NULL,
      bytes INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE TABLE fs_inodes (dev INTEGER, ino INTEGER, file_id INTEGER, created_at TEXT,
      PRIMARY KEY (dev, ino));
    CREATE TABLE fs_dir_inodes (dev INTEGER, ino INTEGER, user_id INTEGER, folder TEXT, created_at TEXT,
      PRIMARY KEY (dev, ino));
    CREATE TABLE storage_provider_usage (user_id INTEGER PRIMARY KEY, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE shares (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER);
    CREATE TABLE share_bundle_items (file_id INTEGER, bundle_id INTEGER);
    CREATE TABLE share_bundles (id INTEGER PRIMARY KEY AUTOINCREMENT);
  `);
  db.prepare('INSERT INTO users(id,quota_bytes,enabled) VALUES(?,?,1)').run(1, 10 * 1024 * 1024 * 1024);
  t.after(() => db.close());
  return { db, activeRoot, trashRoot, viewRoot, managedFiles: createManagedFileStore({ activeRoot, trashRoot }) };
}

function makeView(env) {
  return createSmbView({ db: env.db, activeRoot: env.activeRoot, trashRoot: env.trashRoot, viewRoot: env.viewRoot, managedFiles: env.managedFiles });
}

function insertActiveRow(env, { name, folder = '', size = 10, storedName = null }) {
  const stored = storedName || `${Date.now()}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(16).slice(2, 12)}.bin`;
  const row = { user_id: 1, original_name: name, stored_name: stored, size, mime: 'application/octet-stream', created_at: new Date().toISOString(), folder, storage_root: 'subtree', trashed_at: null };
  const rel = relPathForRow(row, 'active');
  const physical = path.join(env.activeRoot, rel);
  fs.mkdirSync(path.dirname(physical), { recursive: true, mode: 0o700 });
  fs.writeFileSync(physical, Buffer.alloc(row.size, 7));
  const info = env.db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(row.original_name, row.stored_name, row.size, row.mime, row.created_at, row.folder, row.user_id, row.storage_root, row.trashed_at);
  return { ...row, id: Number(info.lastInsertRowid), physical };
}

function putViewFile(env, rel, content) {
  const full = path.join(env.viewRoot, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  fs.writeFileSync(full, content, { mode: 0o600 });
  return full;
}

function viewFiles(viewRoot) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, r);
      else out.push(r);
    }
  };
  walk(viewRoot, '');
  return out;
}

function rowCount(db) { return db.prepare('SELECT COUNT(*) c FROM files').get().c; }
function activeRowCount(db) { return db.prepare('SELECT COUNT(*) c FROM files WHERE trashed_at IS NULL').get().c; }
function rowsByName(db) { return db.prepare('SELECT * FROM files ORDER BY id').all(); }

test('S1: SMB-created file appears in the website (adoption)', async (t) => {
  const env = makeEnv(t);
  const view = makeView(env);
  putViewFile(env, 'u1/FILES/a.txt', 'hello');
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.equal(res.summary.imported, 1);
  const row = rowsByName(env.db)[0];
  assert.equal(row.original_name, 'a.txt');
  assert.equal(row.folder, '');
  assert.equal(row.user_id, 1);
  assert.equal(row.storage_root, 'subtree');
  // Physical canonical file exists and view entry is a hardlink to it.
  const physical = path.join(env.activeRoot, relPathForRow(row, 'active'));
  assert.ok(fs.existsSync(physical));
  assert.equal(fs.statSync(physical).ino, fs.statSync(path.join(env.viewRoot, 'u1', 'FILES', 'a.txt')).ino);
});

test('S2: SMB-created nested folder appears in the website', async (t) => {
  const env = makeEnv(t);
  const view = makeView(env);
  putViewFile(env, 'u1/FILES/docs/sub/b.pdf', 'pdf');
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  const row = rowsByName(env.db)[0];
  assert.equal(row.original_name, 'b.pdf');
  assert.equal(row.folder, 'docs/sub');
  assert.ok(fs.existsSync(path.join(env.activeRoot, relPathForRow(row, 'active'))));
});

test('S3: website-created file appears in SMB', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'web-upload.bin', folder: 'Photos' });
  const view = makeView(env);
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.equal(res.summary.linked, 1);
  const p = path.join(env.viewRoot, 'u1', 'FILES', 'Photos', 'web-upload.bin');
  assert.ok(fs.existsSync(p));
  assert.equal(fs.statSync(p).ino, fs.statSync(row.physical).ino);
});

test('S4: website Trash removes the SMB entry (and no re-adoption)', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'trashme.txt' });
  const view = makeView(env);
  await view.sync();

  const tombstones = [];
  const forgotten = [];
  const lifecycle = createFileLifecycle({
    db: env.db, managedFiles: env.managedFiles, activeRoot: env.activeRoot, trashRoot: env.trashRoot,
    audit: { record() {} },
    onTrashStart: items => { tombstones.push(...items); view.tombstones(items); },
    onTrashed: id => { forgotten.push(id); view.forgetRow(id); }
  });
  const trashed = lifecycle.trashOne(row.id, 1);
  assert.ok(trashed.id);
  assert.equal(tombstones.length, 1);
  assert.equal(forgotten.length, 1);
  assert.equal(env.db.prepare('SELECT trashed_at FROM files WHERE id=?').get(row.id).trashed_at !== null, true);

  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.ok(!fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'trashme.txt')), 'view entry should be gone');
  assert.equal(activeRowCount(env.db), 0);
  // The leftover hardlink must not be adopted as a new file.
  assert.equal(rowCount(env.db), 1);
  // Tombstone was recorded.
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM smb_view_tombstones').get().c, 1);
});

test('S5: restoring from Trash recreates the SMB entry', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'restore.txt' });
  const view = makeView(env);
  await view.sync();
  const lifecycle = createFileLifecycle({ db: env.db, managedFiles: env.managedFiles, activeRoot: env.activeRoot, trashRoot: env.trashRoot, audit: { record() {} } });
  lifecycle.trashOne(row.id, 1);
  const restored = lifecycle.restoreOne(row.id, 1);
  assert.ok(restored.id);
  assert.equal(env.db.prepare('SELECT trashed_at FROM files WHERE id=?').get(row.id).trashed_at, null);
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.ok(fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'restore.txt')));
  assert.equal(activeRowCount(env.db), 1);
});

test('S6: permanent deletion removes the projection', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'gone.txt' });
  const view = makeView(env);
  await view.sync();
  const lifecycle = createFileLifecycle({ db: env.db, managedFiles: env.managedFiles, activeRoot: env.activeRoot, trashRoot: env.trashRoot,
    audit: { record() {} },
    onTrashStart: items => view.tombstones(items),
    onTrashed: id => view.forgetRow(id),
    onPermanentDelete: items => view.notePermanentDeletes(items) });
  lifecycle.trashOne(row.id, 1);
  lifecycle.deleteOne(row.id, 1);
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.ok(!fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'gone.txt')));
  assert.equal(rowCount(env.db), 0);
  assert.ok(env.db.prepare('SELECT COUNT(*) c FROM smb_view_tombstones').get().c >= 1);
});

test('S7: existing hardlinks are not imported as duplicate files', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'one.txt' });
  const view = makeView(env);
  await view.sync();
  assert.equal(rowCount(env.db), 1);
  const res = await view.sync();
  assert.equal(res.summary.imported, 0);
  assert.equal(rowCount(env.db), 1);
});

test('S8: restart does not cause duplicate adoption', async (t) => {
  const env = makeEnv(t);
  putViewFile(env, 'u1/FILES/keep.txt', 'x');
  const v1 = makeView(env);
  await v1.sync();
  assert.equal(rowCount(env.db), 1);
  // "Restart": a brand-new view instance over the same db/roots.
  const v2 = makeView(env);
  const res = await v2.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.equal(res.summary.imported, 0);
  assert.equal(rowCount(env.db), 1);
  const row = rowsByName(env.db)[0];
  assert.equal(row.original_name, 'keep.txt');
});

test('S9+S10: existing database records and metadata stay intact across syncs', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const a = insertActiveRow(env, { name: 'alpha.bin', folder: 'Docs' });
  const b = insertActiveRow(env, { name: 'beta.bin' });
  const view = makeView(env);
  await view.sync();
  const before = rowsByName(env.db);
  await view.sync();
  const after = rowsByName(env.db);
  assert.deepEqual(after.map(r => [r.id, r.original_name, r.stored_name, r.folder, r.storage_root]), before.map(r => [r.id, r.original_name, r.stored_name, r.folder, r.storage_root]));
  assert.equal(activeRowCount(env.db), 2);
});

test('S11: WebDAV/canonical access still resolves the same physical files', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'dav.bin', folder: 'Audio' });
  const view = makeView(env);
  await view.sync();
  // The canonical physical path (what WebDAV and the web file manager stream) is
  // unchanged by the view: same relPathForRow result as before any sync.
  const physical = path.join(env.activeRoot, relPathForRow(row, 'active'));
  assert.ok(fs.existsSync(physical));
  assert.equal(fs.statSync(physical).ino, fs.statSync(path.join(env.viewRoot, 'u1', 'FILES', 'Audio', 'dav.bin')).ino);
});

test('S12: different-filesystem view root fails safely (EXDEV guard)', (t) => {
  const env = makeEnv(t);
  const originalStat = fs.statSync;
  fs.statSync = (p) => {
    if (p === env.viewRoot) return { dev: 999, ino: 2, isDirectory: () => true };
    if (p === env.activeRoot) return { dev: 1, ino: 1, isDirectory: () => true };
    return originalStat(p);
  };
  t.after(() => { fs.statSync = originalStat; });
  assert.throws(() => makeView(env), /different filesystem/);
});

test('S13: bulk view deletion safeguard refuses wholesale wipe', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(insertActiveRow(env, { name: `f${i}.txt` }));
  const view = makeView(env);
  const res0 = await view.sync();
  assert.equal(res0.summary.linked, 12);
  // Simulate a mount problem: every view entry disappears at once.
  for (const id of ids) fs.rmSync(path.join(env.viewRoot, 'u1', 'FILES', `f${id.id - 1}.txt`), { force: true });
  const res = await view.sync();
  assert.match(JSON.stringify(res.summary.errors), /Refusing bulk deletion/);
  assert.equal(activeRowCount(env.db), 12, 'no rows may be trashed by a bulk wipe');
});

test('S14: inode reuse cannot associate an unrelated file (tombstone match rules)', async (t) => {
  const env = makeEnv(t);
  const view = makeView(env);
  // Phase 1: a genuine SMB upload that then gets permanently deleted.
  const file = putViewFile(env, 'u1/FILES/old.txt', 'old-bytes');
  await view.sync();
  assert.equal(rowCount(env.db), 1);
  const row = rowsByName(env.db)[0];
  const st = fs.statSync(file);
  const lifecycle = createFileLifecycle({ db: env.db, managedFiles: env.managedFiles, activeRoot: env.activeRoot, trashRoot: env.trashRoot,
    audit: { record() {} },
    onTrashStart: items => view.tombstones(items),
    onTrashed: id => view.forgetRow(id),
    onPermanentDelete: items => view.notePermanentDeletes(items) });
  lifecycle.trashOne(row.id, 1);
  lifecycle.deleteOne(row.id, 1);
  await view.sync();
  assert.equal(rowCount(env.db), 0);
  assert.ok(env.db.prepare('SELECT COUNT(*) c FROM smb_view_tombstones').get().c >= 1);

  // Phase 2: the "reused" inode — same dev/ino, different size/mtime (new
  // content), as if the filesystem recycled the inode for a fresh upload.
  env.db.prepare('UPDATE smb_view_tombstones SET size=?, mtime_ms=?')
    .run(st.size + 100, st.mtimeMs - 60000);
  // A new SMB file appears (new inode) named reused.txt -> must be adopted.
  putViewFile(env, 'u1/FILES/reused.txt', 'new');
  const res = await view.sync();
  assert.equal(res.summary.imported, 1);
  assert.equal(rowCount(env.db), 1);
  assert.equal(rowsByName(env.db)[0].original_name, 'reused.txt');

  // Phase 3: exact tombstone match (same size+mtime, same inode) must be
  // treated as a ghost, never adopted. Simulate a leftover hardlink to the
  // deleted file by inserting a tombstone with the ghost file's actual
  // dev/ino (the view entry is a hardlink to the same inode).
  const ghost = putViewFile(env, 'u1/FILES/ghost.txt', 'old-bytes');
  const gs = fs.statSync(ghost);
  // Remove the old tombstone (wrong inode) and insert one matching the ghost.
  env.db.prepare('DELETE FROM smb_view_tombstones').run();
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 7 * 86400000).toISOString();
  env.db.prepare('INSERT INTO smb_view_tombstones(user_id,dev,ino,size,mtime_ms,created_at,expires_at) VALUES(?,?,?,?,?,?,?)')
    .run(1, gs.dev, gs.ino, gs.size, gs.mtimeMs, now, expires);
  const res2 = await view.sync();
  assert.equal(res2.summary.imported, 0);
  assert.ok(!fs.existsSync(ghost), 'exact ghost match must be removed, not adopted');
  assert.equal(rowCount(env.db), 1);
});

test('S15: quota accounting remains correct for SMB uploads', async (t) => {
  const env = makeEnv(t);
  env.db.prepare('UPDATE users SET quota_bytes=? WHERE id=?').run(100, 1);
  const view = makeView(env);
  const big = putViewFile(env, 'u1/FILES/big.bin', Buffer.alloc(500));
  const res = await view.sync();
  assert.equal(res.ok, false);
  assert.match(JSON.stringify(res.summary.errors), /413|quota/i);
  assert.equal(rowCount(env.db), 0, 'over-quota upload must not be registered');
  assert.ok(fs.existsSync(big), 'source file must be left untouched on quota failure');
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM quota_reservations').get().c, 0, 'no reservation may leak');

  env.db.prepare('UPDATE users SET quota_bytes=? WHERE id=?').run(10 * 1024 * 1024 * 1024, 1);
  const res2 = await view.sync();
  assert.equal(res2.summary.imported, 1);
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM quota_reservations').get().c, 0);
  const row = rowsByName(env.db)[0];
  assert.equal(row.size, 500);
  const physical = path.join(env.activeRoot, relPathForRow(row, 'active'));
  assert.equal(fs.statSync(physical).size, 500);
});

test('missing canonical link = SMB delete is converted to trash', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'victim.txt' });
  const view = makeView(env);
  await view.sync();
  fs.unlinkSync(path.join(env.viewRoot, 'u1', 'FILES', 'victim.txt'));
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.equal(res.summary.trashed, 1);
  assert.equal(activeRowCount(env.db), 0);
  assert.ok(env.db.prepare('SELECT trashed_at FROM files WHERE id=?').get(row.id).trashed_at);
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM smb_view_links WHERE row_id=?').get(row.id).c, 0);
});

test('SMB rename/move updates metadata, not a duplicate', async (t) => {
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const row = insertActiveRow(env, { name: 'orig.txt' });
  const view = makeView(env);
  await view.sync();
  fs.renameSync(path.join(env.viewRoot, 'u1', 'FILES', 'orig.txt'), path.join(env.viewRoot, 'u1', 'FILES', 'renamed.txt'));
  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.equal(res.summary.renamed, 1);
  assert.equal(rowCount(env.db), 1);
  assert.equal(rowsByName(env.db)[0].original_name, 'renamed.txt');
  assert.ok(fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'renamed.txt')));
});

test('S16: size recorded at adoption is reconciled when the writer keeps flushing', async (t) => {
  // Production evidence (v1.1.3 investigation): two adopted rows recorded
  // 1048576 and 0 bytes while their physical files finished at 2790224 and
  // 131072 bytes — the SMB writer was still flushing through its open handle
  // when the sync adopted the file, and nothing ever corrected files.size.
  const env = makeEnv(t);
  env.managedFiles = createManagedFileStore({ activeRoot: env.activeRoot, trashRoot: env.trashRoot });
  const view = makeView(env);
  putViewFile(env, 'u1/FILES/growing.bin', Buffer.alloc(100, 7));
  const res1 = await view.sync();
  assert.equal(res1.summary.imported, 1);
  const row = rowsByName(env.db)[0];
  assert.equal(row.size, 100);

  // Simulate the SMB writer appending through the view hardlink after adoption.
  fs.appendFileSync(path.join(env.viewRoot, 'u1', 'FILES', 'growing.bin'), Buffer.alloc(900, 9));
  const res2 = await view.sync();
  assert.equal(res2.ok, true, JSON.stringify(res2.summary));
  assert.equal(rowsByName(env.db)[0].size, 1000, 'files.size must be reconciled with the physical file');
  assert.equal(rowCount(env.db), 1);
});
