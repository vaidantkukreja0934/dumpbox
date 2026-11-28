#!/usr/bin/env node
// Phase 2F: audit actors — system default label, user actors, list shape.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-audit-'));
const db = new Database(path.join(tmp, 'test.db'));
const { runMigrations, migrations } = require(path.join(ROOT, 'backend/core/migrations'));
runMigrations(db, migrations, { backupDir: null });
const audit = require(path.join(ROOT, 'backend/core/audit')).createAudit(db);

const users = db.prepare('INSERT INTO users(username,password,role,enabled,quota_bytes,created_at) VALUES(?,?,?,1,?,?)');
users.run('actor1', 'x', 'USER', 1024 ** 3, new Date().toISOString());
const actorId = db.prepare('SELECT id FROM users WHERE username=?').get('actor1').id;

// System event without request → default "system" label, no actor id.
audit.record(null, { action: 'storage.reconcile.remove', targetType: 'file', targetId: 'k', result: 'success' });
// Explicit system label wins.
audit.record(null, { action: 'maintenance.delete-expired-trash', targetType: 'file', targetId: 'x', actorLabel: 'system:maintenance' });
// User event with req session gets actor id, no label.
audit.record({ session: { user: { id: actorId } }, ip: '127.0.0.1', requestId: 'r1' },
  { action: 'file.upload', targetType: 'file', targetId: '1' });

const rows = audit.list({ limit: 10 });
assert.equal(rows.length, 3);
const system = rows.find(r => r.action === 'storage.reconcile.remove');
assert.equal(system.actorLabel, 'system');
assert.equal(system.actorId, null);
const maintenance = rows.find(r => r.action === 'maintenance.delete-expired-trash');
assert.equal(maintenance.actorLabel, 'system:maintenance');
const upload = rows.find(r => r.action === 'file.upload');
assert.equal(upload.actorId, actorId);
assert.equal(upload.actorLabel, null);
assert.equal(upload.requestIp, '127.0.0.1');
assert.equal(upload.requestId, 'r1');

console.log('Audit actor tests passed: system default label, explicit label, user actor.');
db.close();
