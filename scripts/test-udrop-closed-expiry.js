#!/usr/bin/env node
// C-02 regression: a closed one-time Universal Drop link must stop being
// owner-visible once it expires and must be retired by the sweeper.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-udrop-closed-'));
const dataDir = path.join(root, 'data');
const storageDir = path.join(root, 'storage');
const activeRoot = path.join(storageDir, 'active');
fs.mkdirSync(dataDir, { recursive: true });
for (const name of ['active', 'trash', 'rooms']) fs.mkdirSync(path.join(storageDir, name), { recursive: true });
process.env.DUMPBOX_DATA_DIR = dataDir;
process.env.DUMPBOX_STORAGE_DIR = storageDir;
process.env.DUMPBOX_SESSION_SECRET = 'closed-expiry-test-secret-32bytes';

const db = new Database(path.join(dataDir, 'dumpbox.db'));
configureConnection(db);
runMigrations(db);
const { createUniversalDropService } = require('../backend/core/universal-drop-service');
const owner = Number(db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
  VALUES('closed-owner','x','USER',1,?,?)`).run(1e9, new Date().toISOString()).lastInsertRowid);

let clock = Date.now();
const service = createUniversalDropService({ db, activeRoot, secret: process.env.DUMPBOX_SESSION_SECRET, now: () => clock });

const { token, session } = service.createSession({
  userId: owner, label: 'one-time', expiresInHours: 1, allowMultiple: false,
  maxFileBytes: 1024, maxTotalBytes: 10240
});
assert.equal(session.status, 'active');

const stagedName = `.dumpbox-upload-pending-${Date.now()}-${'a'.repeat(32)}`;
fs.writeFileSync(path.join(activeRoot, stagedName), 'data');
service.recordUploads({ token, files: [{ filename: stagedName, size: 4, originalname: 'note.txt' }] });
assert.notEqual(db.prepare('SELECT closed_at FROM universal_drop_sessions WHERE id=?').get(session.id).closed_at, null);

// Still unexpired: a closed one-time link remains owner-visible.
assert.equal(service.listSessions(owner).some(row => row.id === session.id), true);
assert.equal(service.resolvePublic(token), null, 'closed link is not usable even before expiry');

// Past expiry: the same closed link disappears and is retired by the sweeper.
clock += 2 * 60 * 60 * 1000;
assert.equal(service.listSessions(owner).some(row => row.id === session.id), false);
assert.equal(service.getSession(owner, session.id), null);
assert.equal(service.resolvePublic(token), null);
const result = service.expireSessions({ at: clock });
assert.ok(result.expired >= 1, 'sweeper retires the expired closed link');
assert.equal(db.prepare('SELECT COUNT(*) AS c FROM universal_drop_sessions WHERE id=?').get(session.id).c, 0);

db.close();
fs.rmSync(root, { recursive: true, force: true });
console.log('C-02 closed-link expiry checks passed (visible before expiry, hidden and retired after).');
