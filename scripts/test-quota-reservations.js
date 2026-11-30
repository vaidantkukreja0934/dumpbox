'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const {
  reserveUserQuota,
  consumeQuotaReservation,
  releaseQuotaReservation
} = require('../backend/core/quota');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-quota-reservations-'));
const filename = path.join(root, 'quota.db');
const worker = path.join(__dirname, 'quota-reservation-worker.js');

function launch(bytes) {
  return new Promise((resolve, reject) => {
    const child = fork(worker, [filename, '1', String(bytes)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let reply;
    child.on('message', value => { reply = value; });
    child.on('error', reject);
    child.on('exit', code => {
      if (code !== 0) return reject(new Error(`Quota worker exited ${code}`));
      if (!reply) return reject(new Error('Quota worker returned no result'));
      resolve(reply);
    });
  });
}

async function main() {
  let db = new Database(filename);
  configureConnection(db);
  try {
  runMigrations(db);
  db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
    .run('quota-test', 'test-hash', 'USER', 10);

  // Forked workers open their own connections; forking while this handle is
  // open makes children inherit sqlite fds and die with SQLITE_IOERR_FSTAT.
  db.close();
  const raced = await Promise.all([launch(6), launch(6)]);
  db = new Database(filename);
  configureConnection(db);
  assert.equal(raced.filter(result => result.ok).length, 1, 'only one simultaneous reservation fits');
  assert.equal(raced.filter(result => result.status === 413).length, 1, 'the competing reservation sees committed capacity');
  const winningId = raced.find(result => result.ok).reservationId;
  assert.equal(db.prepare('SELECT SUM(bytes) AS n FROM quota_reservations WHERE user_id=1').get().n, 6);

  consumeQuotaReservation(db, winningId, 1, () => {
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id)
      VALUES('reserved.bin','reserved.bin',6,'application/octet-stream',?,'',1)`).run(new Date().toISOString());
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quota_reservations').get().n, 0, 'commit consumes reservation atomically');
  let quotaError;
  assert.throws(() => reserveUserQuota(db, 1, 5), error => {
    quotaError = error;
    return error.status === 413;
  }, 'committed bytes remain charged');
  assert.equal(quotaError.usedBytes, 6, 'quota error reports the caller its own usage');
  assert.equal(quotaError.quotaBytes, 10, 'quota error reports the caller its own limit');
  assert.equal(quotaError.remainingBytes, 4, 'quota error reports remaining capacity');

  // Expired reservations must be reclaimed by the next reservation attempt.
  db.prepare(`INSERT INTO quota_reservations(id,user_id,operation,bytes,created_at,expires_at)
    VALUES('stale-expired','1','upload',1,1,2)`).run();
  const afterExpiry = reserveUserQuota(db, 1, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quota_reservations WHERE id=?').get(afterExpiry.id).n, 1,
    'only the fresh reservation remains after stale recovery');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quota_reservations WHERE id=?').get('stale-expired').n, 0,
    'expired reservations are reclaimed after a process crash');
  releaseQuotaReservation(db, afterExpiry.id, 1);

  const releasable = reserveUserQuota(db, 1, 1, { operation: 'failure-cleanup' });
  assert.equal(releaseQuotaReservation(db, releasable.id, 1), true);
  assert.equal(releaseQuotaReservation(db, releasable.id, 1), false, 'release is idempotent');
  console.log('Quota reservation tests passed: concurrent capacity claim, atomic conversion, release, and expiry recovery.');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
