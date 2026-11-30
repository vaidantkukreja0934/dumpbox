#!/usr/bin/env node
// ST-02 regression: an external folder rename must rewrite only the leading
// path prefix, leaving repeated segments deeper in the path untouched.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler } = require('../backend/core/storage-reconciler');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-rename-cascade-'));
const db = new Database(path.join(root, 'db.sqlite'));
configureConnection(db);
runMigrations(db);
db.prepare('INSERT INTO users(id,username,password) VALUES(1,?,?)').run('owner', 'unused');

const paths = ['a', 'a/a', 'a/a/a', 'a/b', 'ab'];
const insertFolder = db.prepare('INSERT INTO folders(id,name,path,created_at,user_id) VALUES(?,?,?,?,1)');
const insertFile = db.prepare(`INSERT INTO files(id,original_name,stored_name,size,created_at,folder,user_id,storage_root)
  VALUES(?,?,?,?,?,?,1,'subtree')`);
paths.forEach((folder, index) => {
  insertFolder.run(index + 1, folder.split('/').pop(), folder, new Date().toISOString());
  insertFile.run(index + 1, `${index}.txt`, `${index}.txt`, 1, new Date().toISOString(), folder);
});

const summary = { updated: [], errors: [] };
const reconciler = new StorageReconciler({ db, activeRoot: path.join(root, 'active'), trashRoot: path.join(root, 'trash'), intervalMs: 3600000 });
reconciler.renameCascade('a', 'b', 1, summary, 'a');
assert.deepEqual(summary.errors, []);

const expected = new Map([
  ['a', 'b'], ['a/a', 'b/a'], ['a/a/a', 'b/a/a'], ['a/b', 'b/b'], ['ab', 'ab']
]);
for (const [before, after] of expected) {
  const id = paths.indexOf(before) + 1;
  assert.equal(db.prepare('SELECT path FROM folders WHERE id=?').get(id).path, after, `folder ${before}`);
  assert.equal(db.prepare('SELECT folder FROM files WHERE id=?').get(id).folder, after, `file in ${before}`);
}

// A second rename from the new prefix must still be prefix-bounded.
reconciler.renameCascade('b', 'c', 1, summary, 'b');
assert.equal(db.prepare('SELECT path FROM folders WHERE path=?').get('c/a/a').path, 'c/a/a');
assert.equal(db.prepare('SELECT path FROM folders WHERE path=?').get('ab').path, 'ab');

db.close();
fs.rmSync(root, { recursive: true, force: true });
console.log('ST-02 rename cascade checks passed (a, a/a, a/a/a, a/b, ab).');
