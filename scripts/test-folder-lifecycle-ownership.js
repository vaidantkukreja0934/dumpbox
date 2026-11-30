#!/usr/bin/env node
// C-02 regression: folder Trash/Restore must pass complete owner metadata to
// the managed-file store, including files in nested folders and other users'
// identically named folders.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-folder-lifecycle-'));
process.env.DUMPBOX_DATA_DIR = root;
process.env.DUMPBOX_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-folder-storage-'));

const { db } = require('../backend/core/db');
const { createManagedFileStore } = require('../backend/core/managed-file-store');
const { createFolderLifecycle } = require('../backend/core/folder-lifecycle');

const activeRoot = path.join(root, 'active');
const trashRoot = path.join(root, 'trash');
fs.mkdirSync(activeRoot, { recursive: true });
fs.mkdirSync(trashRoot, { recursive: true });

let passed = 0;
const pass = message => { passed += 1; console.log(`PASS ${message}`); };

try {
  db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)').run('owner', 'hash', 'USER', 1000000);
  db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)').run('other', 'hash', 'USER', 1000000);

  const managedFiles = createManagedFileStore({ activeRoot, trashRoot });
  const lifecycle = createFolderLifecycle({
    db, managedFiles, activeRoot, trashRoot,
    audit: { record() {} }
  });

  const insertFolder = (userId, folderPath, name = path.posix.basename(folderPath)) =>
    Number(db.prepare('INSERT INTO folders(name,path,user_id,created_at) VALUES(?,?,?,?)')
      .run(name, folderPath, userId, new Date().toISOString()).lastInsertRowid);
  const insertFile = (userId, storedName, folder) =>
    Number(db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,user_id,storage_root,folder)
      VALUES(?,?,?,?,?,?,?,?)`).run(storedName, storedName, 4, 'text/plain', new Date().toISOString(),
      userId, 'subtree', folder).lastInsertRowid);

  const rootFolder = insertFolder(1, 'project');
  const nestedFolder = insertFolder(1, 'project/nested');
  const otherFolder = insertFolder(2, 'project');
  const rootFileId = insertFile(1, 'root-file.txt', 'project');
  const nestedFileId = insertFile(1, 'nested-file.txt', 'project/nested');
  const otherFileId = insertFile(2, 'other-file.txt', 'project');

  const stage = row => {
    const target = managedFiles.ownerPath(row, 'active');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'ABCD');
  };
  stage(db.prepare('SELECT * FROM files WHERE id=?').get(rootFileId));
  stage(db.prepare('SELECT * FROM files WHERE id=?').get(nestedFileId));
  stage(db.prepare('SELECT * FROM files WHERE id=?').get(otherFileId));

  const trashed = lifecycle.trashOne(rootFolder, 1);
  assert.equal(trashed.folderCount, 2);
  assert.equal(trashed.fileCount, 2);
  pass('folder containing files and a nested folder can be trashed');

  assert.equal(db.prepare('SELECT 1 FROM folders WHERE id=?').get(rootFolder), undefined);
  assert.equal(db.prepare('SELECT 1 FROM folders WHERE id=?').get(nestedFolder), undefined);
  assert.ok(db.prepare('SELECT 1 FROM folders WHERE id=?').get(otherFolder), 'other user folder survives');
  assert.equal(db.prepare('SELECT trashed_at FROM files WHERE id=?').get(otherFileId).trashed_at, null);
  pass('trash is confined to the requesting owner');

  const restored = lifecycle.restoreOne(trashed.id, 1);
  assert.equal(restored.folderCount, 2);
  assert.equal(restored.restoredFileCount, 2);
  pass('folder Trash record can be restored');

  const restoredRows = db.prepare('SELECT id,user_id,folder,stored_name,storage_root FROM files WHERE id IN (?,?) ORDER BY id')
    .all(rootFileId, nestedFileId);
  assert.equal(restoredRows.length, 2);
  for (const row of restoredRows) {
    assert.equal(row.user_id, 1);
    assert.equal(fs.readFileSync(managedFiles.ownerPath(row, 'active'), 'utf8'), 'ABCD');
  }
  assert.equal(restoredRows[1].folder, 'project/nested');
  pass('restored nested file keeps owner metadata and content');

  console.log(`Folder lifecycle ownership checks passed: ${passed}`);
} finally {
  const safeRemove = target => {
    try { require('node:child_process').execFileSync('chmod', ['-R', 'u+w', target], { stdio: 'ignore' }); } catch {}
    fs.rmSync(target, { recursive: true, force: true });
  };
  safeRemove(root);
  safeRemove(process.env.DUMPBOX_STORAGE_DIR);
}
