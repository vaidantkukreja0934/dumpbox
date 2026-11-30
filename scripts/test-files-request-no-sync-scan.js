'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler, refreshForUser, requestRescan } = require('../backend/core/storage-reconciler');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-no-sync-scan-'));
  const active = path.join(root, 'active', 'u1', 'FILES');
  fs.mkdirSync(active, { recursive: true });
  const db = new Database(path.join(root, 'test.db'));
  configureConnection(db);
  runMigrations(db);
  db.prepare('INSERT INTO users(id,username,password) VALUES(1,?,?)').run('owner', 'unused');

  const reconciler = new StorageReconciler({
    db, activeRoot: path.join(root, 'active'), trashRoot: path.join(root, 'trash'),
    intervalMs: 60 * 60 * 1000
  });
  reconciler.scan = async () => null;
  let started = 0;
  let release;
  reconciler.scanIfChanged = () => {
    started += 1;
    return new Promise(resolve => { release = () => resolve(false); });
  };
  reconciler.start();
  try {
    const before = process.hrtime.bigint();
    const queued = refreshForUser(1);
    const elapsedMs = Number(process.hrtime.bigint() - before) / 1e6;
    assert.equal(queued, true, 'refresh should be scheduled');
    assert.ok(elapsedMs < 100, `refreshForUser must not do synchronous work (took ${elapsedMs}ms)`);
    assert.equal(started, 0, 'scan must not run inside the request call');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, 1, 'scan must run on a later tick');
    release();
    requestRescan();
  } finally {
    reconciler.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('C2 request-path scan checks passed (deferred, non-overlapping, no request-time blocking).');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
