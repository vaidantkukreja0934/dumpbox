'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Job queue integration tests against the live production engine
 * (backend/core/jobs.js). Covers: claim + completion, retry with backoff,
 * deduplication, cancellation, worker-lease expiry recovery, and safe
 * handler-error handling.
 */

const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { createJobQueue } = require('../backend/core/jobs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-job-queue-'));
const noopAudit = { record() {} };

async function main() {
  const db = new Database(path.join(root, 'jobs.db'));
  configureConnection(db);
  try {
    runMigrations(db);
    const queue = createJobQueue(db, { leaseMs: 60_000 });

    // --- claim + completion --------------------------------------------------
    let count = 0;
    const handlers = new Map([['test.once', async payload => { count += payload.increment; }]]);
    const onceId = queue.enqueue('test.once', { increment: 2 }, { availableAt: 0 });
    assert.equal(queue.list().length, 1);
    assert.equal(await queue.runOne(handlers, { at: 0 }), true, 'queued job should run');
    assert.equal(count, 2);
    assert.equal(queue.get(onceId).status, 'succeeded');

    // --- retry with backoff ---------------------------------------------------
    let attempts = 0;
    handlers.set('test.retry', async () => {
      attempts += 1;
      if (attempts < 2) throw Object.assign(new Error('private diagnostic'), { code: 'TEST_FAILURE' });
    });
    const retryId = queue.enqueue('test.retry', {}, { availableAt: 0, maxAttempts: 2 });
    assert.equal(await queue.runOne(handlers, { at: 0 }), true);
    assert.equal(queue.get(retryId).status, 'pending', 'failed attempt must be requeued');
    assert.equal(await queue.runOne(handlers, { at: 100_000 }), true, 'retry must run');
    assert.equal(attempts, 2);
    assert.equal(queue.get(retryId).status, 'succeeded');

    // --- deduplication ----------------------------------------------------------
    const dupA = queue.enqueue('test.once', {}, { dedupeKey: 'test:unique', availableAt: Date.now() + 1_000_000 });
    const dupB = queue.enqueue('test.once', {}, { dedupeKey: 'test:unique', availableAt: Date.now() + 1_000_000 });
    assert.equal(dupB, dupA, 'deduplicated enqueue must reuse the existing job');

    // --- cancellation (pending) ---------------------------------------------------
    const cancelResult = queue.requestCancelWithAudit(dupA, {}, noopAudit);
    assert.equal(cancelResult.status, 'cancelled');
    assert.equal(cancelResult.changed, true);
    const secondCancel = queue.requestCancelWithAudit(dupA, {}, noopAudit);
    assert.equal(secondCancel.status, 'cancelled');
    assert.equal(secondCancel.changed, false, 'repeat cancellation is a no-op');

    // --- worker-lease expiry recovery ------------------------------------------------
    const expired = db.prepare(`INSERT INTO background_jobs
      (type,payload_json,status,attempts,max_attempts,available_at,lease_owner,lease_until,created_at,updated_at)
      VALUES('test.once','{}','running',1,5,0,'dead-worker',0,0,0)`).run().lastInsertRowid;
    const reclaimed = queue.claim({ at: 100 });
    assert.ok(reclaimed, 'expired running job must be reclaimable');
    assert.equal(Number(reclaimed.id), Number(expired));
    assert.equal(reclaimed.status, 'running');
    db.prepare(`UPDATE background_jobs SET status='running',attempts=max_attempts,lease_until=0 WHERE id=?`).run(expired);

    const terminal = db.prepare(`INSERT INTO background_jobs
      (type,payload_json,status,attempts,max_attempts,available_at,lease_owner,lease_until,created_at,updated_at)
      VALUES('test.once','{}','running',2,2,0,'dead-worker',0,0,0)`).run().lastInsertRowid;
    assert.equal(queue.claim({ at: 100 }), null, 'terminal expired job must not be reclaimable');
    assert.equal(queue.get(terminal).status, 'failed', 'terminal expired lease must be marked failed');

    // --- handler errors are contained ------------------------------------------------
    handlers.set('test.explode', async () => { throw Object.assign(new Error('private diagnostic'), { code: 'TEST_FAILURE' }); });
    const boomId = queue.enqueue('test.explode', {}, { availableAt: 0 });
    assert.equal(await queue.runOne(handlers, { at: 0 }), true, 'handler crash must not take down the worker');
    const boomStatus = queue.get(boomId).status;
    assert.ok(['failed', 'pending'].includes(boomStatus), 'failed handler lands in a terminal or retry state');

    console.log('Background job tests passed: claim, completion, retry, unique scheduling, cancellation, lease recovery, and safe errors.');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
