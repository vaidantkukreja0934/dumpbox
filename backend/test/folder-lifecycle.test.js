'use strict';
// Regression tests for folder Trash SMB-view protection (v1.1.3).
// Folder trash must tombstone every staged file inode before commit so a
// view sync in the cleanup window cannot adopt leftover hardlinks as new
// uploads (the same resurrection bug fixed for single-file/WebDAV trash).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createSmbView, MARKER } = require('../core/smb-view');
const { createManagedFileStore } = require('../core/managed-file-store');
const { createFolderLifecycle } = require('../core/folder-lifecycle');
const { relPathForRow } = require('../core/storage-ownership');

function makeEnv(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'folderlc-test-'));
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
    CREATE TABLE folder_trash (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, original_path TEXT NOT NULL,
      folder_snapshot_json TEXT NOT NULL, restore_file_ids_json TEXT NOT NULL,
      trashed_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE TABLE folder_shares (id INTEGER PRIMARY KEY AUTOINCREMENT, folder_id INTEGER, revoked_at TEXT, expires_at TEXT);
    CREATE TABLE quota_reservations (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, operation TEXT NOT NULL,
      bytes INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE TABLE fs_inodes (dev INTEGER, ino INTEGER, file_id INTEGER, created_at TEXT, PRIMARY KEY (dev, ino));
    CREATE TABLE fs_dir_inodes (dev INTEGER, ino INTEGER, user_id INTEGER, folder TEXT, created_at TEXT, PRIMARY KEY (dev, ino));
    CREATE TABLE storage_provider_usage (user_id INTEGER PRIMARY KEY, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE shares (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER, revoked_at TEXT, expires_at TEXT);
    CREATE TABLE share_bundle_items (file_id INTEGER, folder_id INTEGER, bundle_id INTEGER);
    CREATE TABLE share_bundles (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_at TEXT, expires_at TEXT);
  `);
  db.prepare('INSERT INTO users(id,quota_bytes,enabled) VALUES(?,?,1)').run(1, 10 * 1024 * 1024 * 1024);
  db.prepare('INSERT INTO users(id,quota_bytes,enabled) VALUES(?,?,1)').run(2, 10 * 1024 * 1024 * 1024);
  db.prepare('INSERT INTO storage_provider_usage(user_id,size) VALUES(1,0)').run();
  db.prepare('INSERT INTO storage_provider_usage(user_id,size) VALUES(2,0)').run();
  t.after(() => db.close());
  return { db, activeRoot, trashRoot, viewRoot, managedFiles: createManagedFileStore({ activeRoot, trashRoot }) };
}

function insertFolder(env, name, folderPath, userId = 1) {
  const info = env.db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
    .run(name, folderPath, new Date().toISOString(), userId);
  return Number(info.lastInsertRowid);
}

function insertActiveRow(env, { name, folder = '', size = 10, userId = 1 }) {
  const stored = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(16).slice(2, 12)}.bin`;
  const row = { user_id: userId, original_name: name, stored_name: stored, size, mime: 'application/octet-stream', created_at: new Date().toISOString(), folder, storage_root: 'subtree', trashed_at: null };
  const physical = path.join(env.activeRoot, relPathForRow(row, 'active'));
  fs.mkdirSync(path.dirname(physical), { recursive: true, mode: 0o700 });
  fs.writeFileSync(physical, Buffer.alloc(size, 7));
  const info = env.db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(row.original_name, row.stored_name, row.size, row.mime, row.created_at, row.folder, row.user_id, row.storage_root, row.trashed_at);
  return { ...row, id: Number(info.lastInsertRowid), physical };
}

function makeWired(env, calls) {
  const view = createSmbView({ db: env.db, activeRoot: env.activeRoot, trashRoot: env.trashRoot, viewRoot: env.viewRoot, managedFiles: env.managedFiles });
  const lifecycle = createFolderLifecycle({
    db: env.db, managedFiles: env.managedFiles, activeRoot: env.activeRoot, trashRoot: env.trashRoot,
    audit: { record() {} },
    onMutation: () => { calls.mutations++; },
    onTrashStart: items => { calls.tombstoneItems.push(...items); view.tombstones(items); },
    onTrashed: id => { calls.forgotten.push(id); view.forgetRow(id); },
    onPermanentDelete: items => { calls.permanentItems.push(...items); view.notePermanentDeletes(items); },
  });
  return { view, lifecycle };
}

function seedTree(env) {
  const docsId = insertFolder(env, 'Docs', 'Docs');
  insertFolder(env, 'Sub', 'Docs/Sub');
  insertActiveRow(env, { name: 'top.txt', folder: 'Docs' });
  insertActiveRow(env, { name: 'nested.txt', folder: 'Docs/Sub' });
  return docsId;
}

test('folder trash tombstones nested files and nothing resurrects', async (t) => {
  const env = makeEnv(t);
  const calls = { mutations: 0, tombstoneItems: [], forgotten: [], permanentItems: [] };
  const { view, lifecycle } = makeWired(env, calls);
  const docsId = seedTree(env);
  await view.sync();
  assert.ok(fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'Docs', 'Sub', 'nested.txt')));

  const result = lifecycle.trashOne(docsId, 1);
  assert.ok(result.id);
  assert.equal(result.fileCount, 2);
  assert.equal(calls.tombstoneItems.length, 2, 'every staged file must be tombstoned');
  assert.equal(calls.forgotten.length, 2);
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM files WHERE trashed_at IS NULL').get().c, 0);

  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.ok(!fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'Docs', 'top.txt')));
  assert.ok(!fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'Docs', 'Sub', 'nested.txt')));
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM files').get().c, 2, 'no resurrection rows');
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM files WHERE trashed_at IS NULL').get().c, 0);
});

test('folder restore recreates folders/files and notifies mutation', async (t) => {
  const env = makeEnv(t);
  const calls = { mutations: 0, tombstoneItems: [], forgotten: [], permanentItems: [] };
  const { view, lifecycle } = makeWired(env, calls);
  const docsId = seedTree(env);
  await view.sync();
  const trashed = lifecycle.trashOne(docsId, 1);
  await view.sync();
  const mutationsBefore = calls.mutations;

  const restored = lifecycle.restoreOne(trashed.id, 1);
  assert.equal(restored.restoredFileCount, 2);
  assert.ok(calls.mutations > mutationsBefore);
  assert.ok(env.db.prepare("SELECT 1 FROM folders WHERE path='Docs'").get());
  assert.ok(env.db.prepare("SELECT 1 FROM folders WHERE path='Docs/Sub'").get());
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM files WHERE trashed_at IS NULL').get().c, 2);

  const res = await view.sync();
  assert.equal(res.ok, true, JSON.stringify(res.summary));
  assert.ok(fs.existsSync(path.join(env.viewRoot, 'u1', 'FILES', 'Docs', 'Sub', 'nested.txt')));
});

test('folder trash expiry tombstones contents via onPermanentDelete', async (t) => {
  const env = makeEnv(t);
  const calls = { mutations: 0, tombstoneItems: [], forgotten: [], permanentItems: [] };
  const { view, lifecycle } = makeWired(env, calls);
  const docsId = seedTree(env);
  await view.sync();
  lifecycle.trashOne(docsId, 1);
  calls.permanentItems.length = 0;

  const expired = lifecycle.deleteExpired({ retentionDays: 1, now: Date.now() + 2 * 86400000 });
  assert.equal(expired.count, 1);
  assert.equal(calls.permanentItems.length, 2);
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM folder_trash').get().c, 0);
});

test('folder trash is user-isolated', async (t) => {
  const env = makeEnv(t);
  const calls = { mutations: 0, tombstoneItems: [], forgotten: [], permanentItems: [] };
  const { lifecycle } = makeWired(env, calls);
  const docsId = seedTree(env);

  const result = lifecycle.trashOne(docsId, 2);
  assert.equal(result, null);
  assert.equal(calls.tombstoneItems.length, 0);
  assert.equal(env.db.prepare('SELECT COUNT(*) c FROM files WHERE trashed_at IS NULL').get().c, 2);
});
