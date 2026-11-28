'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runMigrations } = require('../backend/core/migrations');
const { createAuthThrottle } = require('../backend/core/auth-throttle');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-throttle-'));
const filename = path.join(root, 'test.db');
let clock = 100000;
try {
  let db = new Database(filename);
  runMigrations(db);
  let limiter = createAuthThrottle(db, { maxFailures: 2, windowMs: 1000, blockMs: 3000, now: () => clock });
  const first = limiter.check('192.0.2.15');
  assert.equal(first.blocked, false);
  limiter.recordFailure(first.bucket);
  limiter.recordFailure(first.bucket);
  assert.equal(limiter.check('192.0.2.15').blocked, true);
  db.close();

  db = new Database(filename);
  limiter = createAuthThrottle(db, { maxFailures: 2, windowMs: 1000, blockMs: 3000, now: () => clock });
  assert.equal(limiter.check('192.0.2.15').blocked, true, 'lockout survives a process/database reconnection');
  clock += 3001;
  assert.equal(limiter.check('192.0.2.15').blocked, false, 'lockout expires');
  const state = limiter.check('192.0.2.15');
  limiter.recordFailure(state.bucket);
  limiter.recordSuccess(state.bucket);
  assert.equal(limiter.check('192.0.2.15').blocked, false, 'successful login clears failures');
  console.log('Persistent authentication-throttle tests passed: threshold, restart, expiry, reset.');
  db.close();
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
