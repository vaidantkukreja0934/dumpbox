#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'preflight-upgrade.js');

function pause(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-preflight-'));
  try {
    // Ready case: fresh DB (migrations run) + storage dir.
    const data = path.join(root, 'data');
    fs.mkdirSync(data, { recursive: true });
    fs.mkdirSync(path.join(root, 'storage', 'active'), { recursive: true });
    const db = new Database(path.join(data, 'dumpbox.db'));
    const { runMigrations } = require(path.join(ROOT, 'backend/core/migrations'));
    runMigrations(db, undefined, { backupDir: null });
    db.close();

    let r = spawnSync(process.execPath, [SCRIPT, '--data-dir', data, '--storage-dir', path.join(root, 'storage', 'active')], { encoding: 'utf8' });
    assert.equal(r.status, 0, `ready preflight should exit 0: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /READY FOR UPGRADE/);
    assert.match(r.stdout, /Database integrity check passed/);
    // Assert against the actual latest migration version so adding a migration
    // does not make this test stale.
    const { migrations } = require(path.join(ROOT, 'backend/core/migrations'));
    const latestVersion = migrations[migrations.length - 1].version;
    assert.match(r.stdout, new RegExp(`Database schema version: ${latestVersion}`));

    // JSON mode.
    r = spawnSync(process.execPath, [SCRIPT, '--data-dir', data, '--storage-dir', path.join(root, 'storage', 'active'), '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ready, true);
    assert.ok(parsed.checks.some(c => c.id === 'db-integrity' && c.level === 'ok'));

    // Blocked case: corrupted database file.
    const badDir = path.join(root, 'bad');
    fs.mkdirSync(badDir, { recursive: true });
    const badDb = path.join(badDir, 'dumpbox.db');
    fs.writeFileSync(badDb, Buffer.from('not a real sqlite database at all'));
    r = spawnSync(process.execPath, [SCRIPT, '--data-dir', badDir, '--storage-dir', path.join(root, 'storage', 'active')], { encoding: 'utf8' });
    assert.equal(r.status, 1, `corrupt DB should exit 1: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /UPGRADE BLOCKED/);

    // Invalid argument.
    r = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' });
    assert.equal(r.status, 2);

    console.log('P4 preflight-upgrade: PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(err => { console.error(err); process.exit(1); });
