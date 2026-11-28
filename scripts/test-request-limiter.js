'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { createRequestLimiter } = require('../backend/core/request-limiter');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-request-limiter-'));
const file = path.join(root, 'rate.db');
try {
  let db = new Database(file);
  configureConnection(db);
  runMigrations(db);
  // The request_budgets table belongs to a legacy module no longer created by
  // migrations; the test creates it so the historical behavior stays covered.
  db.exec(`CREATE TABLE IF NOT EXISTS request_budgets (
    bucket TEXT PRIMARY KEY,
    window_started_at INTEGER NOT NULL,
    request_count INTEGER NOT NULL,
    blocked_until INTEGER
  )`);
  let limiter = createRequestLimiter(db);
  assert.equal(limiter.consume('poll:ip', { now: 0, windowMs: 1000, maxRequests: 2, blockMs: 2000 }).allowed, true);
  assert.equal(limiter.consume('poll:ip', { now: 1, windowMs: 1000, maxRequests: 2, blockMs: 2000 }).allowed, true);
  db.close();

  db = new Database(file);
  configureConnection(db);
  limiter = createRequestLimiter(db);
  const blocked = limiter.consume('poll:ip', { now: 2, windowMs: 1000, maxRequests: 2, blockMs: 2000 });
  assert.equal(blocked.allowed, false, 'request count persists across process/database reopen');
  assert.equal(blocked.retryAfterSeconds, 2);
  assert.equal(limiter.consume('poll:ip', { now: 1999, windowMs: 1000, maxRequests: 2, blockMs: 2000 }).allowed, false);
  assert.equal(limiter.consume('poll:ip', { now: 2002, windowMs: 1000, maxRequests: 2, blockMs: 2000 }).allowed, true);
  console.log('Persistent request-limiter tests passed: request budget, restart persistence, retry-after, and window reset.');
  db.close();
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
