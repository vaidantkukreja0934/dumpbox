'use strict';

const crypto = require('crypto');

function createAuthThrottle(db, options = {}) {
  const windowMs = options.windowMs ?? 15 * 60 * 1000;
  const maxFailures = options.maxFailures ?? 10;
  const blockMs = options.blockMs ?? windowMs;
  const now = options.now ?? Date.now;
  const bucketFor = value => crypto.createHash('sha256')
    .update(String(value || 'unknown').slice(0, 160))
    .digest('hex');

  const read = db.prepare('SELECT failures, window_started_at, blocked_until FROM auth_attempts WHERE bucket=?');
  const remove = db.prepare('DELETE FROM auth_attempts WHERE bucket=?');
  const write = db.prepare(`INSERT INTO auth_attempts(bucket,failures,window_started_at,blocked_until)
    VALUES(?,?,?,?) ON CONFLICT(bucket) DO UPDATE SET
    failures=excluded.failures, window_started_at=excluded.window_started_at,
    blocked_until=excluded.blocked_until`);
  const cleanup = db.prepare(`DELETE FROM auth_attempts
    WHERE window_started_at < ? AND (blocked_until IS NULL OR blocked_until <= ?)`);
  let checks = 0;

  function check(identity) {
    const bucket = bucketFor(identity);
    const current = now();
    if (++checks % 128 === 0) cleanup.run(current - windowMs, current);
    let row = read.get(bucket);
    if (row && current - row.window_started_at >= windowMs) {
      remove.run(bucket);
      row = undefined;
    }
    if (!row) return { bucket, blocked: false, retryAfterSeconds: 0 };
    if (row.blocked_until && row.blocked_until > current) {
      return { bucket, blocked: true, retryAfterSeconds: Math.ceil((row.blocked_until - current) / 1000) };
    }
    return { bucket, blocked: false, retryAfterSeconds: 0 };
  }

  function recordFailure(bucket) {
    const current = now();
    const run = db.transaction(() => {
      let row = read.get(bucket);
      if (!row || current - row.window_started_at >= windowMs) {
        row = { failures: 0, window_started_at: current, blocked_until: null };
      }
      const failures = row.failures + 1;
      const blockedUntil = failures >= maxFailures ? current + blockMs : null;
      write.run(bucket, failures, row.window_started_at, blockedUntil);
      return failures;
    });
    run.immediate();
  }

  function recordSuccess(bucket) {
    if (bucket) remove.run(bucket);
  }

  function consumeAttempt(identity) {
    const bucket = bucketFor(identity);
    const current = now();
    if (++checks % 128 === 0) cleanup.run(current - windowMs, current);
    return db.transaction(() => {
      let row = read.get(bucket);
      if (row && current - row.window_started_at >= windowMs) {
        remove.run(bucket);
        row = undefined;
      }
      if (row?.blocked_until && row.blocked_until > current) {
        return { bucket, blocked: true, retryAfterSeconds: Math.ceil((row.blocked_until - current) / 1000) };
      }
      const windowStartedAt = row?.window_started_at ?? current;
      const failures = Number(row?.failures || 0) + 1;
      const blockedUntil = failures >= maxFailures ? current + blockMs : null;
      write.run(bucket, failures, windowStartedAt, blockedUntil);
      return { bucket, blocked: false, retryAfterSeconds: 0, attempts: failures };
    }).immediate();
  }

  return { check, recordFailure, recordSuccess, consumeAttempt };
}

module.exports = { createAuthThrottle };
