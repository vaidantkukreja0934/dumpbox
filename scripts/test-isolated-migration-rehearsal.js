'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Isolated migration rehearsal — disposable fixtures only.
 * Exercises EXISTING migration/recovery machinery:
 *   - backend/core/migrations.js (runMigrations, ledger, v27, backup-before-migrate)
 *   - backend/core/migration-backup.js (createMigrationBackup + SHA-256 manifest)
 *   - backend/core/restore-validation.js (validateAndMigrateRestoredDatabase)
 *   - backend/core/storage-ownership.js (subtree construction/resolution)
 *   - backend/core/jobs.js inspectManagedStorage (final row<->file consistency, A1)
 * Scenario mapping to the requested rehearsal list is printed in the summary.
 * Data-copy migration scenarios (manifest copy/resume/cutover/rollback) have NO
 * existing implementation in this codebase; they are reported BLOCKED, not
 * simulated.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { migrations, runMigrations } = require('../backend/core/migrations');
const { createMigrationBackup } = require('../backend/core/migration-backup');
const { validateAndMigrateRestoredDatabase } = require('../backend/core/restore-validation');
const ownership = require('../backend/core/storage-ownership');
const { inspectManagedStorage } = require('../backend/core/jobs');

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-mig-rehearsal-'));
const activeRoot = path.join(fixtureRoot, 'active');
const trashRoot = path.join(fixtureRoot, 'trash');
const dataDir = path.join(fixtureRoot, 'data');
const backupDir = path.join(fixtureRoot, 'migration-backups');
fs.mkdirSync(activeRoot, { recursive: true });
fs.mkdirSync(trashRoot, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

function sha256File(filename) {
  return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}

function writeDeterministic(filename, bytes) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = (i * 7 + 3) & 0xff;
  fs.writeFileSync(filename, buf);
}

const LATEST_VERSION = migrations[migrations.length - 1].version;
const results = [];

function record(id, description, status, detail = '') {
  results.push({ id, description, status, detail });
  console.log(`[${status}] ${id} — ${description}${detail ? ' | ' + detail : ''}`);
}

async function main() {
  console.log(`FIXTURE ROOT (safe isolation): ${fixtureRoot}`);
  console.log(`  env DUMPBOX_DATA_DIR=${process.env.DUMPBOX_DATA_DIR || '(unset)'}`);
  console.log(`  env DUMPBOX_STORAGE_DIR=${process.env.DUMPBOX_STORAGE_DIR || '(unset)'}`);
  if (!fixtureRoot.startsWith('/tmp/dumpbox-mig-rehearsal-')) {
    throw new Error('Fixture root outside allowed /tmp pattern — aborting');
  }

  const db = new Database(path.join(dataDir, 'dumpbox.db'));
  configureConnection(db);
  try {
    // --- Base schema migration (v27) + legacy-shaped seed ---------------------
    const first = runMigrations(db, undefined, { backupDir });
    assert.equal(first.version, LATEST_VERSION, `fresh fixture migrated to v${LATEST_VERSION}`);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('mig-admin', 'hash', 'ADMIN', 100000);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('mig-alice', 'hash', 'USER', 100000);
    const now = new Date().toISOString();

    // Legacy flat rows: user 1 and user 2, one trashed, one orphan on disk.
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
      VALUES(?,?,?,?,?,?,?,'legacy')`)
      .run('legacy1.bin', 'legacy1.bin', 1000, 'application/octet-stream', now, '@dump', 1);
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
      VALUES(?,?,?,?,?,?,?,'legacy')`)
      .run('legacy2.bin', 'legacy2.bin', 2000, 'application/octet-stream', now, 'Docs', 2);
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
      VALUES(?,?,?,?,?,?,?,'legacy',?)`)
      .run('trash1.bin', 'trash1.bin', 300, 'application/octet-stream', now, '@dump', 1, now);
    db.prepare(`INSERT INTO folders(name,path,user_id,created_at) VALUES(?,?,?,?)`).run('@dump', '@dump', 1, now);
    db.prepare(`INSERT INTO folders(name,path,user_id,created_at) VALUES(?,?,?,?)`).run('Docs', 'Docs', 2, now);

    writeDeterministic(path.join(activeRoot, 'legacy1.bin'), 1000);
    writeDeterministic(path.join(activeRoot, 'legacy2.bin'), 2000);
    writeDeterministic(path.join(trashRoot, 'trash1.bin'), 300);
    writeDeterministic(path.join(activeRoot, 'orphan3.bin'), 512); // no DB row

    const legacyExpected = { files: 3, trashed: 1, activeBytes: 3000, trashBytes: 300 };
    const fileRows = db.prepare('SELECT COUNT(*) c FROM files').get().c;
    const trashed = db.prepare('SELECT COUNT(*) c FROM files WHERE trashed_at IS NOT NULL').get().c;
    assert.equal(fileRows, legacyExpected.files, 'seed file-row count');
    assert.equal(trashed, legacyExpected.trashed, 'seed trashed count');
    record('S1', 'Legacy inventory vs database records (seed verification)', 'PASS',
      `rows=${fileRows} trashed=${trashed}`);

    // --- R1: schema-migration idempotency (repeated execution) --------------
    const ledgerBefore = db.prepare('SELECT COUNT(*) c FROM schema_migrations').get().c;
    const second = runMigrations(db, undefined, { backupDir });
    const ledgerAfter = db.prepare('SELECT COUNT(*) c FROM schema_migrations').get().c;
    assert.equal(second.version, LATEST_VERSION, `re-run stays at v${LATEST_VERSION}`);
    assert.equal(ledgerAfter, ledgerBefore, 'no duplicate ledger entries on re-run');
    record('R1', 'Repeated migration execution is idempotent (schema engine)', 'PASS',
      `version=${LATEST_VERSION} ledger=${ledgerBefore}->${ledgerAfter}`);

    // --- R2: row<->file consistency through the A1 integrity check ----------
    const integrity = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(integrity.missing, 0, 'all seeded files present');
    assert.equal(integrity.sizeMismatch, 0, 'sizes match');
    assert.equal(integrity.unsafe, 0, 'no unsafe paths');
    assert.equal(integrity.orphan, 1, 'orphan disk file detected exactly once');
    record('R2', 'Final row-to-file consistency (existing integrity check)', 'PASS',
      `checked=${integrity.checked} orphan=${integrity.orphan} missing=${integrity.missing} issues=${integrity.issues}`);

    // --- R3: user-subtree construction via existing ownership helper ---------
    const u1 = ownership.ensureUserSubtree(activeRoot, 1);
    const u2 = ownership.ensureUserSubtree(activeRoot, 2);
    assert.equal(fs.lstatSync(u1).mode & 0o777, 0o700, 'u1 subtree 0700');
    assert.equal(fs.lstatSync(u2).mode & 0o777, 0o700, 'u2 subtree 0700');
    assert.equal(ownership.relPathForRow({ user_id: 2, stored_name: 'x.bin', storage_root: 'subtree' }, 'active'),
      'u2/FILES/x.bin', 'subtree rel path');
    assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x.bin', storage_root: 'legacy' }, 'active'),
      'x.bin', 'legacy rel path stays flat');
    fs.writeFileSync(path.join(u1, 'sub1.bin'), 'sub1');
    fs.writeFileSync(path.join(u2, 'sub2.bin'), 'sub2');
    record('R3', 'Multiple-user subtree construction and resolution', 'PASS',
      'u1/u2 created 0700; relPathForRow subtree/legacy verified');

    // --- R4: pre-migration DB backup manifest (SHA-256) + recovery ----------
    const backup = createMigrationBackup(db, backupDir, LATEST_VERSION);
    const manifest = JSON.parse(fs.readFileSync(backup.manifest, 'utf8'));
    assert.equal(manifest.integrity, 'ok');
    assert.equal(manifest.targetVersion, LATEST_VERSION);
    assert.equal(manifest.sha256, sha256File(backup.filename), 'manifest sha256 matches backup file');
    assert.ok(manifest.counts.users >= 2 && manifest.counts.files === 3, 'manifest counts correct');
    record('R4', 'Pre-migration backup manifest creation/verification', 'PASS',
      `sha256=${manifest.sha256.slice(0, 16)}… counts=${JSON.stringify(manifest.counts)}`);

    // Tamper a restored copy: validation must fail loudly.
    const tampered = path.join(dataDir, 'tampered.db');
    fs.copyFileSync(backup.filename, tampered);
    const fd = fs.openSync(tampered, 'r+');
    const b = Buffer.from('X');
    fs.writeSync(fd, b, 0, 1, 4);
    fs.closeSync(fd);
    assert.throws(() => validateAndMigrateRestoredDatabase(tampered, { backupDir }), /integrity|check|error/i);
    record('R4b', 'Recovery validation rejects tampered backup', 'PASS', 'tampered copy refused');

    // Restored pristine backup passes validation.
    const restored = path.join(dataDir, 'restored.db');
    fs.copyFileSync(backup.filename, restored);
    const restoredResult = validateAndMigrateRestoredDatabase(restored, { backupDir });
    assert.equal(restoredResult.version, LATEST_VERSION);
    assert.equal(restoredResult.integrity, 'ok');
    record('R4c', 'Recovery validation passes pristine backup', 'PASS',
      `version=${restoredResult.version} admins=${restoredResult.activeAdmins}`);

    // --- Blocked-by-missing-implementation scenarios (no fabrication) -------
    record('R5', 'Copy interruption and resume (data migration)', 'BLOCKED',
      'no legacy→subtree data-copy implementation exists in this codebase');
    record('R6', 'Repeated data-migration idempotency', 'BLOCKED',
      'no data-migration implementation to repeat (schema engine idempotency covered by R1)');
    record('R7', 'Duplicate names / conflicting destinations / missing·changed source', 'BLOCKED',
      'no data-migration code path exists');
    record('R8', 'Insufficient-space / low-disk simulation', 'BLOCKED',
      'no low-disk test abstraction exists; real FS must not be filled');
    record('R9', 'Atomic cutover in isolated fixture', 'BLOCKED',
      'no cutover flag/staging implementation exists (blueprint §9 is plan-only)');
    record('R10', 'Rollback preserving original legacy tree', 'BLOCKED',
      'no migration rollback implementation exists');

    console.log('\nREHEARSAL SUMMARY (JSON):');
    console.log(JSON.stringify({ fixtureRoot, results }, null, 2));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error('REHEARSAL FAILED:', error.stack || error.message);
  process.exitCode = 1;
});
