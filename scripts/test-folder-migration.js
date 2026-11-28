#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-folder-migration-'));
const data = path.join(temp, 'data');
const storage = path.join(temp, 'storage');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(storage, { recursive: true });
for (const name of ['active', 'trash', 'rooms']) {
  fs.mkdirSync(path.join(storage, name), { recursive: true });
}
const dbPath = path.join(data, 'dumpbox.db');
try {
  const old = new Database(dbPath);
  old.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, password TEXT NOT NULL);
    INSERT INTO users(id,username,password) VALUES(1,'owner-a','x'),(2,'owner-b','x');
    CREATE TABLE files(id INTEGER PRIMARY KEY, original_name TEXT NOT NULL, stored_name TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT, created_at TEXT NOT NULL, trashed_at TEXT, folder TEXT DEFAULT 'All Files', user_id INTEGER REFERENCES users(id));
    CREATE TABLE folders(id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL, user_id INTEGER REFERENCES users(id));
    INSERT INTO folders(id,name,path,created_at,user_id) VALUES(7,'Shared','Shared','2026-01-01T00:00:00.000Z',1);
    CREATE TABLE folder_shares(id INTEGER PRIMARY KEY, token TEXT UNIQUE NOT NULL, folder_id INTEGER NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(folder_id) REFERENCES folders(id));
    INSERT INTO folder_shares(id,token,folder_id,created_at) VALUES(9,'legacy-test-token',7,'2026-01-01T00:00:00.000Z');
  `);
  old.close();

  process.env.DUMPBOX_DATA_DIR = data;
  process.env.DUMPBOX_STORAGE_DIR = storage;
  const { db } = require('../backend/core/db');
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='folders'").get().sql;
  assert.doesNotMatch(schema, /path\s+TEXT\s+UNIQUE/i, 'global path uniqueness must be removed');
  db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)').run('Shared','Shared',new Date().toISOString(),2);
  const samePath = db.prepare('SELECT id,user_id FROM folders WHERE path=? ORDER BY user_id').all('Shared');
  assert.equal(samePath.length, 2, 'both owners must be able to use the same path');
  assert.deepEqual(samePath.map((r) => r.user_id), [1, 2]);
  assert.equal(db.prepare('SELECT folder_id FROM folder_shares WHERE id=9').get().folder_id, 7, 'existing share foreign keys must survive migration');
  assert.equal(db.pragma('foreign_key_check').length, 0, 'migration must leave no foreign-key violations');
  db.close();
  console.log('Folder migration test passed: duplicate owner paths allowed; existing IDs and share references preserved.');
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
