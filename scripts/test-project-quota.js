#!/usr/bin/env node
// Phase 2D: project-quota mapping, accounting and capability helpers.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-pq-'));
const db = new Database(path.join(tmp, 'test.db'));
const { runMigrations, migrations } = require(path.join(ROOT, 'backend/core/migrations'));
runMigrations(db, migrations, { backupDir: null });

const users = db.prepare('INSERT INTO users(username,password,role,enabled,quota_bytes,created_at) VALUES(?,?,?,1,?,?)');
users.run('u1', 'x', 'USER', 1024 ** 3, new Date().toISOString());
users.run('u2', 'x', 'USER', 2 * 1024 ** 3, new Date().toISOString());
const id1 = db.prepare('SELECT id FROM users WHERE username=?').get('u1').id;
const id2 = db.prepare('SELECT id FROM users WHERE username=?').get('u2').id;

const pq = require(path.join(ROOT, 'backend/core/project-quota'));

// Seed a managed file row so used-bytes accounting is observable.
db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
  VALUES('a.bin','a.bin',2048,'application/octet-stream',?, '', ?, 'subtree')`)
  .run(new Date().toISOString(), id1);

assert.equal(pq.projectIdForUser(db, id1), null);
const first = pq.allocateProjectId(db, id1);
assert.equal(first.allocated, true);
assert.equal(first.projectId, 1);
assert.equal(pq.projectIdForUser(db, id1), 1);
assert.equal(pq.allocateProjectId(db, id1).allocated, false); // idempotent
const second = pq.allocateProjectId(db, id2);
assert.equal(second.projectId, 2);
assert.equal(pq.projectIdForUser(db, id2), 2);
assert.throws(() => pq.setProjectId(db, id1, 0), TypeError);
assert.equal(pq.setProjectId(db, id1, 5), true);
assert.equal(pq.projectIdForUser(db, id1), 5);

const summary = pq.projectQuotaSummary(db, id1, path.join(tmp, 'storage'));
assert.equal(summary.quotaBytes, 1024 ** 3);
assert.equal(summary.usedBytes, 2048);
assert.ok(summary.capability && typeof summary.capability.available === 'boolean');
assert.ok(['kernel project quota', 'reservation-based'].includes(summary.enforced));

console.log('Project quota tests passed: allocation, idempotency, accounting, capabilities.');
db.close();
