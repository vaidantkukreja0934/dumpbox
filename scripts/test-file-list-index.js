'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { migrations, runMigrations } = require('../backend/core/migrations');

const SQL = `SELECT id FROM files WHERE user_id=? AND trashed_at IS NULL ORDER BY created_at DESC`;

function checkPlan(db, label) {
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${SQL}`).all(1).map(row => row.detail).join(' | ');
  assert.match(plan, /idx_files_user_trash_created/, `${label} must use the new index (plan: ${plan})`);
  assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/, `${label} must avoid a sort (plan: ${plan})`);
}

function seed(db) {
  db.prepare('INSERT INTO users(id,username,password) VALUES(1,?,?)').run('owner', 'unused');
  const insert = db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id)
    VALUES(?,?,?,?,?,?,1)`);
  for (let i = 0; i < 20; i++) {
    insert.run(`f${i}.bin`, `f${i}.bin`, 1, 'application/octet-stream',
      new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), '');
  }
}

function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-file-index-'));
  try {
    const fresh = new Database(path.join(root, 'fresh.db'));
    configureConnection(fresh);
    runMigrations(fresh);
    assert.equal(fresh.pragma('user_version', { simple: true }), migrations.at(-1).version);
    seed(fresh);
    checkPlan(fresh, 'fresh install');

    const upgrade = new Database(path.join(root, 'upgrade.db'));
    configureConnection(upgrade);
    runMigrations(upgrade, migrations.slice(0, -1));
    assert.equal(upgrade.pragma('user_version', { simple: true }), migrations.at(-2).version);
    seed(upgrade);
    const before = upgrade.prepare(`EXPLAIN QUERY PLAN ${SQL}`).all(1).map(r => r.detail).join(' | ');
    assert.doesNotMatch(before, /idx_files_user_trash_created/, 'pre-upgrade database must lack the index');
    runMigrations(upgrade);
    assert.equal(upgrade.pragma('user_version', { simple: true }), migrations.at(-1).version);
    checkPlan(upgrade, 'upgraded database');
    fresh.close();
    upgrade.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('C1 composite index checks passed (fresh install, upgrade, query plans).');
}

main();
