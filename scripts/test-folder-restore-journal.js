#!/usr/bin/env node
// FM-01 regression: interrupted folder/file restores must recover staged files
// into the row's original logical folder (including nested folders and @dump),
// while trashed rows keep their flat Trash location.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { cleanupPendingFileDeletes } = require('../backend/core/file-lifecycle');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-folder-restore-'));
const activeRoot = path.join(root, 'active');
const trashRoot = path.join(root, 'trash');
fs.mkdirSync(activeRoot, { recursive: true });
fs.mkdirSync(trashRoot, { recursive: true });

function insertFile(db, { name, folder, trashed = false }) {
  const result = db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    name, name, 4, 'text/plain', new Date().toISOString(), folder, 1, 'subtree',
    trashed ? new Date().toISOString() : null
  );
  return Number(result.lastInsertRowid);
}

function stage(db, { name, folder, trashed = false, contents = 'ABCD' }) {
  const id = insertFile(db, { name, folder, trashed });
  const areaRoot = trashed ? trashRoot : activeRoot;
  const pending = path.join(areaRoot, '.dumpbox-delete-pending');
  fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(pending, `${id}-${Date.now()}-${process.pid}-0`), contents);
  return id;
}

function expectRecovered(db, id, expected) {
  const before = cleanupPendingFileDeletes(db, activeRoot, trashRoot);
  assert.ok(before >= 1, `staged file ${id} should be recovered`);
  assert.ok(fs.existsSync(expected), `staged file ${id} should be at ${expected}`);
  assert.equal(fs.readFileSync(expected, 'utf8').length, 4);
  const after = cleanupPendingFileDeletes(db, activeRoot, trashRoot);
  assert.equal(after, 0, 'recovery is idempotent');
}

const db = new Database(path.join(root, 'restore.db'));
configureConnection(db);
try {
  runMigrations(db);
  db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
    .run('restore-user', 'test-hash', 'USER', 1000000);

  // Nested user folder: the row's folder must be part of the active path.
  const nestedName = 'nested.txt';
  const nestedId = stage(db, { name: nestedName, folder: 'a/b' });
  fs.mkdirSync(path.join(activeRoot, 'u1', 'FILES', 'a', 'b'), { recursive: true });
  expectRecovered(db, nestedId, path.join(activeRoot, 'u1', 'FILES', 'a', 'b', nestedName));

  // @dump subfolder is a real directory tree, not a flat dropbox.
  const dumpName = 'dump-photo.txt';
  const dumpId = stage(db, { name: dumpName, folder: '@dump/photos' });
  fs.mkdirSync(path.join(activeRoot, 'u1', 'DUMP', 'photos'), { recursive: true });
  expectRecovered(db, dumpId, path.join(activeRoot, 'u1', 'DUMP', 'photos', dumpName));

  // Trash rows stay flat inside the owner's trash subtree, regardless of folder.
  const trashName = 'trashed.txt';
  const trashId = stage(db, { name: trashName, folder: 'a/b', trashed: true });
  fs.mkdirSync(path.join(trashRoot, 'u1'), { recursive: true });
  expectRecovered(db, trashId, path.join(trashRoot, 'u1', trashName));

  console.log('FM-01 folder restore journal checks passed (nested, @dump, trash).');
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
