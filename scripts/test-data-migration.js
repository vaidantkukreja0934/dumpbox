'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Isolated tests for the DumpBox data migration engine
 * (backend/core/data-migration.js). Uses real implementation code against
 * disposable fixtures only. Never touches production.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { DataMigrationEngine, STAGING_DIR_NAME, mountMigrationStatusApi, sameDevice, probeDeviceId, LockLostError } = require('../backend/core/data-migration');
const http = require('node:http');
const express = require('express');
const { inspectManagedStorage } = require('../backend/core/jobs');
const ownership = require('../backend/core/storage-ownership');

class CountingAudit {
  constructor() { this.events = []; }
  record(req, event) { this.events.push({ req, ...event }); }
}

function fixedBytes(n, seed = 7) {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = (i * seed + 13) & 0xff;
  return buf;
}

function shaOf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-data-migration-test-'));
  const activeRoot = path.join(root, 'active');
  const trashRoot = path.join(root, 'trash');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(activeRoot, { recursive: true });
  fs.mkdirSync(trashRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const db = new Database(path.join(dataDir, 'dumpbox.db'));
  configureConnection(db);
  const firstMig = runMigrations(db, undefined, { backupDir: null });
  assert.equal(firstMig.version, require(path.join(__dirname, '..', 'backend/core/migrations')).migrations.at(-1).version, 'fresh fixture schema version');

  for (const [idx, name] of ['admin', 'alice', 'bob'].entries()) {
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run(name, 'hash', idx === 0 ? 'ADMIN' : 'USER', 500 * 1024 * 1024);
  }

  const audit = new CountingAudit();
  const engine = new DataMigrationEngine({ db, audit, activeRoot, trashRoot });

  function insertLegacy(userId, storedName, size, folder = '@dump', { trashed = false } = {}) {
    const buf = fixedBytes(size);
    const rel = ownership.relPathForRow({ user_id: userId, stored_name: storedName, storage_root: 'legacy' }, 'active');
    fs.writeFileSync(path.join(activeRoot, rel), buf);
    const now = new Date().toISOString();
    const info = db.prepare(`
      INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
      VALUES(?,?,?,?,?,?,?,'legacy',?)
    `).run(storedName, storedName, size, 'application/octet-stream', now, folder, userId, trashed ? now : null);
    return { id: Number(info.lastInsertRowid), sha: shaOf(buf), size, folder, stored_name: storedName, user_id: userId };
  }

  function subtreeAbs(userId, storedName, folder = '@dump') {
    return path.join(activeRoot, ownership.subtreeRel(userId, ownership.logicalToSubtreeRel(folder, storedName)));
  }

  return { root, activeRoot, trashRoot, db, audit, engine, insertLegacy, subtreeAbs };
}

function cleanup(fixture) {
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

const tests = [];

function test(name, fn) { tests.push({ name, fn }); }

test('1 multi-user + nested/empty dirs + cutover', () => {
  const f = makeFixture();
  try {
    const a = f.insertLegacy(2, 'a.bin', 4096);
    const b = f.insertLegacy(2, 'b.bin', 8192, 'Docs');
    const c = f.insertLegacy(3, 'c.bin', 1024, 'Photos');
    fs.mkdirSync(path.join(f.activeRoot, 'emptydir'));

    const { job } = f.engine.startInventory();
    assert.equal(job.manifest.counts.files, 3);
    assert.equal(job.manifest.counts.emptyDirs, 1);
    assert.equal(job.manifest.emptyDirs[0], 'emptydir');
    assert.equal(job.manifest.items.length, 3);

    // Cross-user isolation: dstRel must always mirror row user_id and the
    // logical folder mapping (DUMP for @dump, FILES/<folder> otherwise).
    const expDst = {
      'a.bin': 'u2/DUMP/a.bin',
      'b.bin': 'u2/FILES/Docs/b.bin',
      'c.bin': 'u3/FILES/Photos/c.bin',
    };
    for (const item of job.manifest.items) {
      assert.ok(item.dstRel.startsWith(`u${item.user}/`), `dstRel ${item.dstRel} for user ${item.user}`);
      assert.equal(item.dstRel, expDst[item.srcRel], `dstRel ${item.dstRel} for ${item.srcRel}`);
    }

    f.engine.copyNextBatch({ limitBytes: 1024 * 1024 });
    f.engine.verifyStaged();
    const cut = f.engine.cutover();
    assert.equal(cut.state, 'done');
    assert.equal(cut.applied, 3);

    for (const [row, name, folder] of [[a, 'a.bin', '@dump'], [b, 'b.bin', 'Docs'], [c, 'c.bin', 'Photos']]) {
      const dbRow = f.db.prepare('SELECT storage_root,folder FROM files WHERE id=?').get(row.id);
      assert.equal(dbRow.storage_root, 'subtree');
      assert.equal(dbRow.folder, folder);
      const dest = path.join(f.activeRoot, ownership.subtreeRel(row.user_id, ownership.logicalToSubtreeRel(row.folder, name)));
      const st = fs.statSync(dest);
      assert.ok(st.isFile());
      const ownerDir = path.join(f.activeRoot, `u${row.user_id}`);
      // The owner subtree root stays writable: SMB clients derive a share's
      // maximal access from the share root, so a read-only root would be
      // reported as a read-only share (iPadOS Files then mounts it read-only).
      assert.equal(fs.statSync(ownerDir).mode & 0o777, 0o700, 'owner subtree stays writable 0700');
      assert.equal(shaOf(fs.readFileSync(dest)), row.sha);
      const ino = f.engine.inodes.getInodeByFileId(row.id);
      assert.ok(ino, 'inode bound');
      assert.equal(ino.dev, st.dev);
      assert.equal(ino.ino, st.ino);
    }
    // Legacy originals preserved.
    assert.ok(fs.existsSync(path.join(f.activeRoot, 'a.bin')));
    assert.ok(fs.existsSync(path.join(f.activeRoot, 'b.bin')));
    assert.ok(fs.existsSync(path.join(f.activeRoot, 'c.bin')));
    // Staging empty post-cutover (no leftover files anywhere in the job dir).
    const stagingJobDir = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME, cut.jobId);
    if (fs.existsSync(stagingJobDir)) {
      const leftoverFiles = [];
      (function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) leftoverFiles.push(full);
        }
      })(stagingJobDir);
      assert.deepEqual(leftoverFiles, []);
    }
    // Audit entries present.
    assert.ok(f.audit.events.some(e => e.action === 'storage.migration.apply' && e.actorLabel === 'system:reconciler'));
  } finally { cleanup(f); }
});

test('2 staged tamper detected by verification', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'big.bin', 1 * 1024 * 1024);
    f.engine.startInventory();
    f.engine.copyNextBatch({ limitBytes: 128 * 1024 * 1024 });
    const job = f.engine._currentJob(['verifying', 'copying']);
    const staged = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME, job.id, 'u2/DUMP/big.bin');
    assert.ok(fs.existsSync(staged));
    // Tamper after copy.
    fs.writeFileSync(staged, Buffer.alloc(64, 0xaa));
    assert.throws(() => f.engine.verifyStaged(), /hash mismatch/);
    assert.equal(f.engine.status().state, 'failed');
  } finally { cleanup(f); }
});

test('3 interrupted copy + resume (crash recovery)', () => {
  const f = makeFixture();
  try {
    const expected = [];
    for (let i = 0; i < 5; i++) {
      expected.push(f.insertLegacy(2, `f${i}.bin`, 512 * 1024 + i));
    }
    f.engine.startInventory();

    // First partial batch.
    f.engine.copyNextBatch({ limitBytes: 512 * 1024 });
    const afterFirst = f.engine.status();
    assert.equal(afterFirst.state, 'copying');
    assert.ok(afterFirst.progress > 0 && afterFirst.progress < afterFirst.total);

    // Simulate crash: new engine instance, same job.
    const g = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
    });
    g.copyNextBatch({ limitBytes: 10 * 1024 * 1024 });
    const mid = g.status();
    assert.equal(mid.state, 'verifying');
    g.verifyStaged();
    g.cutover();
    assert.equal(g.status().state, 'done');

    for (const row of expected) {
      assert.ok(fs.existsSync(f.subtreeAbs(2, row.stored_name)), `${row.stored_name} present`);
      assert.ok(fs.existsSync(path.join(f.activeRoot, row.stored_name)), 'legacy kept');
    }
    const rows = f.db.prepare("SELECT COUNT(*) c FROM files WHERE storage_root='subtree'").get().c;
    assert.equal(rows, 5);
  } finally { cleanup(f); }
});

test('4 repeated execution idempotent', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'r.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();
    f.engine.cutover(); // second cutover: no-op
    const again = f.engine.startInventory();
    assert.equal(again.job.manifest.counts.files, 0, 'no legacy rows left');
    f.engine.copyNextBatch();
    assert.equal(f.engine.status().state, 'verifying');
    f.engine.verifyStaged();
    assert.equal(f.engine.status().state, 'cutover_ready');
    f.engine.cutover();
    assert.equal(f.engine.status().state, 'done');
    const rows = f.db.prepare("SELECT COUNT(*) c FROM files WHERE storage_root='subtree'").get().c;
    assert.equal(rows, 1, 'no duplicate rows');
  } finally { cleanup(f); }
});

test('5 source changed after inventory detected', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'grow.bin', 4096);
    f.engine.startInventory();
    fs.appendFileSync(path.join(f.activeRoot, 'grow.bin'), Buffer.alloc(1024));
    f.engine.copyNextBatch();
    const job = f.engine._currentJob(['copying', 'verifying']);
    const item = job.manifest.items.find(i => i.srcRel === 'grow.bin');
    assert.equal(item.state, 'changed');
  } finally { cleanup(f); }
});

test('6 missing source detected', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'ghost.bin', 2048);
    f.engine.startInventory();
    fs.unlinkSync(path.join(f.activeRoot, 'ghost.bin'));
    f.engine.copyNextBatch();
    const job = f.engine._currentJob(['copying', 'verifying']);
    const item = job.manifest.items.find(i => i.srcRel === 'ghost.bin');
    assert.equal(item.state, 'missing');
  } finally { cleanup(f); }
});

test('7 conflicting destination never overwritten', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'conflict.bin', 4096);
    // Pre-existing destination with different content.
    fs.mkdirSync(path.dirname(f.subtreeAbs(2, 'conflict.bin')), { recursive: true });
    fs.writeFileSync(f.subtreeAbs(2, 'conflict.bin'), Buffer.alloc(4096, 0xee));
    f.engine.startInventory();
    f.engine.copyNextBatch();
    const job = f.engine._currentJob(['copying', 'verifying']);
    const item = job.manifest.items.find(i => i.srcRel === 'conflict.bin');
    assert.equal(item.state, 'conflict');
    assert.ok(item.reason.includes('already exists'));
    // Destination bytes unchanged (not overwritten).
    assert.equal(fs.readFileSync(f.subtreeAbs(2, 'conflict.bin'))[0], 0xee);
    // Legacy original intact.
    assert.ok(fs.existsSync(path.join(f.activeRoot, 'conflict.bin')));
  } finally { cleanup(f); }
});

test('8 symlink escape refused', () => {
  const f = makeFixture();
  try {
    const target = path.join(os.tmpdir(), `dumpbox-mig-outside-${process.pid}.bin`);
    fs.writeFileSync(target, fixedBytes(128));
    f.insertLegacy(2, 'evil.lnk', 0);
    fs.unlinkSync(path.join(f.activeRoot, 'evil.lnk'));
    fs.symlinkSync(target, path.join(f.activeRoot, 'evil.lnk'));

    f.engine.startInventory();
    const job = f.engine._currentJob(['copying']);
    const item = job.manifest.items.find(i => i.srcRel === 'evil.lnk');
    assert.equal(item.state, 'unsafe');
    assert.ok(item.reason.includes('symbolic link'));
    f.engine.copyNextBatch();
    assert.ok(fs.lstatSync(path.join(f.activeRoot, 'evil.lnk')).isSymbolicLink(), 'legacy symlink untouched');
    assert.ok(!fs.existsSync(f.subtreeAbs(2, 'evil.lnk')), 'no subtree copy created');
    fs.unlinkSync(target);
  } finally { cleanup(f); }
});

test('9 simulated low disk stops safely and resumes', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'huge.bin', 8 * 1024 * 1024);
    f.insertLegacy(2, 'small.bin', 1024);
    let simulatedFree = 4 * 1024 * 1024;
    const engine = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      freeSpaceProvider: () => simulatedFree,
    });
    engine.startInventory();
    const r = engine.copyNextBatch({ limitBytes: 64 * 1024 * 1024 });
    assert.equal(r.copiedBytes, 0, 'nothing copied when estimate exceeds simulated space');
    assert.ok(engine.status().error && engine.status().error.startsWith('LOW_SPACE'));

    simulatedFree = 64 * 1024 * 1024;
    const r2 = engine.copyNextBatch({ limitBytes: 64 * 1024 * 1024 });
    assert.equal(r2.copiedBytes, 8 * 1024 * 1024 + 1024);
    engine.verifyStaged();
    engine.cutover();
    assert.equal(engine.status().state, 'done');
  } finally { cleanup(f); }
});

test('10 cutover failure partial + resume', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'one.bin', 2048);
    f.insertLegacy(2, 'two.bin', 2048);
    f.insertLegacy(3, 'three.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();

    // Sabotage: replace the u3 directory with a regular file before cutover.
    const u3 = path.join(f.activeRoot, 'u3');
    fs.mkdirSync(u3, { recursive: true });
    fs.rmdirSync(u3);
    fs.writeFileSync(u3, Buffer.alloc(1));

    assert.throws(() => f.engine.cutover(), /Cutover interrupted/);
    assert.equal(f.engine.status().state, 'cutover');
    const report = f.engine.fullReport();
    const applied = report.items.filter(i => i.state === 'applied').length;
    assert.ok(applied >= 2, `expected at least 2 applied, got ${applied}`);

    // Repair and resume.
    fs.unlinkSync(u3);
    fs.mkdirSync(u3, { recursive: true });
    f.engine.cutover();
    assert.equal(f.engine.status().state, 'done');
    const doneReport = f.engine.fullReport();
    assert.equal(doneReport.items.filter(i => i.state === 'applied').length, 3);
  } finally { cleanup(f); }
});

test('11 rollback idempotent, preserves staged data', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'rb.bin', 4096);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();
    assert.equal(f.engine.status().state, 'done');

    const rb1 = f.engine.rollback();
    assert.equal(rb1.state, 'rolled_back');
    const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('rb.bin');
    assert.equal(row.storage_root, 'legacy');
    assert.ok(!fs.existsSync(f.subtreeAbs(2, 'rb.bin')), 'subtree dest moved back');
    assert.ok(fs.existsSync(path.join(f.activeRoot, 'rb.bin')), 'legacy original still present');
    const staged = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME, rb1.jobId, 'u2/DUMP/rb.bin');
    assert.ok(fs.existsSync(staged), 'staged copy preserved for recovery');

    // Repeated rollback is a safe no-op.
    const rb2 = f.engine.rollback();
    assert.equal(rb2.state, 'rolled_back');
    assert.equal(rb2.applied, 0);
    assert.ok(f.audit.events.some(e => e.action === 'storage.migration.rollback'));
  } finally { cleanup(f); }
});

test('13 read-only admin status endpoints are safe and accurate', async () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'api.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();
    assert.equal(f.engine.status().state, 'done');

    const app = express();
    mountMigrationStatusApi({ app, admin: (req, res, next) => next(), db: f.db });
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/api/admin/storage/migration/status`);
      assert.equal(r1.status, 200);
      const j1 = await r1.json();
      assert.equal(j1.supported, true);
      assert.equal(j1.running, false);
      assert.equal(j1.latest.state, 'done');
      assert.equal(j1.latest.counts.files, 1);
      assert.equal(j1.latest.counts.bytes, 2048);

      const r2 = await fetch(`http://127.0.0.1:${port}/api/v1/admin/storage/migration/status`);
      assert.equal(r2.status, 200);
      const j2 = await r2.json();
      assert.equal(j2.data.supported, true);
      assert.equal(j2.data.latest.state, 'done');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally { cleanup(f); }
});

test('12 post-cutover DB/file consistency via integrity check', async () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'z1.bin', 2048);
    f.insertLegacy(2, 'z2.bin', 4096);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();

    const integrity = await inspectManagedStorage(f.db, { activeRoot: f.activeRoot, trashRoot: f.trashRoot });
    assert.equal(integrity.missing, 0);
    assert.equal(integrity.unsafe, 0);
    assert.equal(integrity.sizeMismatch, 0);
    assert.equal(integrity.orphan, 0);
  } finally { cleanup(f); }
});

test('14 legacy staging auto-relocated on resume', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'old.bin', 4096);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    const job = f.engine._currentJob(['copying', 'verifying']);
    const siblingStaging = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME);
    const legacyStaging = path.join(f.activeRoot, STAGING_DIR_NAME);

    // Simulate a pre-relocation engine: move the staged tree into ACTIVE.
    fs.mkdirSync(legacyStaging, { recursive: true });
    fs.renameSync(path.join(siblingStaging, job.id), path.join(legacyStaging, job.id));
    const leftover = fs.readdirSync(siblingStaging);
    assert.deepEqual(leftover, [], 'sibling staging empty after simulating legacy layout');

    // New engine instance must relocate the legacy staging tree automatically.
    const h = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
    });
    assert.equal(h.recoveryBlocked, null, 'automatic relocation succeeded');
    assert.ok(!fs.existsSync(legacyStaging), 'legacy staging gone after relocation');
    assert.ok(fs.existsSync(path.join(siblingStaging, job.id)), 'staging present under new sibling root');

    h.verifyStaged();
    h.cutover();
    assert.equal(h.status().state, 'done');
    assert.ok(fs.existsSync(f.subtreeAbs(2, 'old.bin')));
  } finally { cleanup(f); }
});

test('15 legacy staging conflict blocks engine safely', () => {
  const f = makeFixture();
  try {
    // Occupy the new staging location with unrelated content.
    const siblingStaging = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME);
    fs.writeFileSync(path.join(siblingStaging, 'unrelated-file'), Buffer.alloc(4));
    // Put a legacy staging tree in ACTIVE too.
    const legacyStaging = path.join(f.activeRoot, STAGING_DIR_NAME);
    fs.mkdirSync(path.join(legacyStaging, 'somejob'), { recursive: true });

    const h = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
    });
    assert.ok(h.recoveryBlocked, 'engine reports recovery blocked');
    assert.equal(h.recoveryBlocked.code, 'LEGACY_STAGING_CONFLICT');
    assert.throws(() => h.startInventory(), /blocked/);
    assert.throws(() => h.copyNextBatch(), /blocked/);
    assert.throws(() => h.rollback(), /blocked/);
    assert.equal(h.status().recoveryBlocked.code, 'LEGACY_STAGING_CONFLICT');
    // Manual recovery: clear the conflicted sibling, then a fresh engine recovers.
    fs.rmSync(siblingStaging, { recursive: true, force: true });
    const h2 = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
    });
    assert.equal(h2.recoveryBlocked, null);
  } finally { cleanup(f); }
});

test('16 rollback refuses replaced destination (hash mismatch)', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'rb1.bin', 4096);
    f.insertLegacy(2, 'rb2.bin', 8192);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();

    // Replace rb1's destination after cutover (unrelated content).
    const dest1 = f.subtreeAbs(2, 'rb1.bin');
    fs.writeFileSync(dest1, Buffer.alloc(4096, 0xab));

    const rb = f.engine.rollback();
    assert.equal(rb.conflicts, 1);
    assert.equal(rb.applied, 1, 'rb2 still rolled back');
    const report = f.engine.fullReport();
    const item1 = report.items.find(i => i.srcRel === 'rb1.bin');
    assert.equal(item1.state, 'rollback_conflict');
    assert.ok(item1.reason.includes('hash mismatch'));
    assert.equal(fs.readFileSync(dest1)[0], 0xab, 'replaced destination left untouched');
    const row1 = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('rb1.bin');
    assert.equal(row1.storage_root, 'subtree', 'row untouched for conflicted item');
    const row2 = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('rb2.bin');
    assert.equal(row2.storage_root, 'legacy', 'clean item restored');

    // Repeated rollback stays idempotent (same conflict reported).
    const rb2 = f.engine.rollback();
    assert.equal(rb2.conflicts, 1);
    assert.equal(rb2.applied, 0);
  } finally { cleanup(f); }
});

test('17 rollback refuses symlink destination', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'sl.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();

    const target = path.join(os.tmpdir(), `dumpbox-rollback-outside-${process.pid}.bin`);
    fs.writeFileSync(target, fixedBytes(2048));
    const dest = f.subtreeAbs(2, 'sl.bin');
    fs.unlinkSync(dest);
    fs.symlinkSync(target, dest);

    const rb = f.engine.rollback();
    assert.equal(rb.conflicts, 1);
    const report = f.engine.fullReport();
    const item = report.items.find(i => i.srcRel === 'sl.bin');
    assert.equal(item.state, 'rollback_conflict');
    assert.ok(item.reason.includes('symbolic link') || item.reason.includes('regular file'));
    assert.ok(fs.lstatSync(dest).isSymbolicLink(), 'symlink preserved');
    const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('sl.bin');
    assert.equal(row.storage_root, 'subtree');
    fs.unlinkSync(target);
  } finally { cleanup(f); }
});

test('18 rollback handles missing destination idempotently', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'gone.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();

    const dest = f.subtreeAbs(2, 'gone.bin');
    fs.unlinkSync(dest);

    const rb1 = f.engine.rollback();
    assert.equal(rb1.conflicts, 1);
    const report = f.engine.fullReport();
    const item = report.items.find(i => i.srcRel === 'gone.bin');
    assert.equal(item.state, 'rollback_conflict');
    assert.ok(item.reason.includes('missing'));
    const rb2 = f.engine.rollback();
    assert.equal(rb2.conflicts, 1);
    assert.equal(rb2.applied, 0);
    const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('gone.bin');
    assert.equal(row.storage_root, 'subtree');
  } finally { cleanup(f); }
});

test('19 per-job worker lock: busy result, TTL expiry, release', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'lock.bin', 4096);
    f.engine.startInventory();
    const job = f.engine._currentJob(['copying']);

    // Engine A holds the lock.
    const a = new DataMigrationEngine({ db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot });
    const lockA = a._acquireJobLock(job.id);
    assert.ok(lockA.acquired);

    // Engine B copy attempts return busy without corrupting anything.
    const b = new DataMigrationEngine({ db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot });
    const busy = b.copyNextBatch();
    assert.equal(busy.busy, true);
    assert.equal(busy.lockOwner, lockA.owner);
    assert.equal(a.status().state, 'copying');

    // Explicit release lets B proceed.
    a._releaseJobLock(job.id, lockA.owner);
    const r = b.copyNextBatch();
    assert.equal(r.busy, false);
    b.verifyStaged();
    b.cutover();
    assert.equal(b.status().state, 'done');
  } finally { cleanup(f); }
});

test('19b lock TTL lets a crashed worker’s lock expire', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'ttl.bin', 4096);
    f.engine.startInventory();
    const job = f.engine._currentJob(['copying']);

    // Simulate a crashed worker: lock taken long ago.
    f.db.prepare('UPDATE migration_jobs SET lock_owner=?, lock_taken_at=? WHERE id=?')
      .run('crashed-worker', Date.now() - 2 * 60 * 1000, job.id);

    const b = new DataMigrationEngine({ db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot });
    const r = b.copyNextBatch();
    assert.equal(r.busy, false, 'stale lock stolen after TTL');
    b.verifyStaged();
    b.cutover();
    assert.equal(b.status().state, 'done');
  } finally { cleanup(f); }
});

test('20 per-item low-space detection stops, resumes cleanly', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'a.bin', 1024 * 1024);
    f.insertLegacy(2, 'b.bin', 4 * 1024 * 1024);
    let calls = 0;
    const engine = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      freeSpaceProvider: () => {
        calls += 1;
        // First call (batch-level estimate) reports plenty; per-item calls
        // then report exhaustion to exercise the per-item guard.
        return calls === 1 ? 64 * 1024 * 1024 : 1 * 1024 * 1024;
      },
    });
    engine.startInventory();
    const r = engine.copyNextBatch({ limitBytes: 64 * 1024 * 1024 });
    assert.equal(r.state, 'low_space', 'per-item guard stops with low_space state');
    assert.equal(r.copiedBytes, 0);
    assert.ok(engine.status().error && engine.status().error.startsWith('LOW_SPACE'));

    // Resume once space becomes available.
    const engine2 = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      freeSpaceProvider: () => 64 * 1024 * 1024,
    });
    const r2 = engine2.copyNextBatch({ limitBytes: 64 * 1024 * 1024 });
    assert.equal(r2.copiedBytes, 5 * 1024 * 1024);
    engine2.verifyStaged();
    engine2.cutover();
    assert.equal(engine2.status().state, 'done');
  } finally { cleanup(f); }
});

test('20b simulated ENOSPC during copy converts to low_space, cleans temp', () => {
  const f = makeFixture();
  const originalCopyFileSync = fs.copyFileSync;
  try {
    f.insertLegacy(2, 'nospc.bin', 1 * 1024 * 1024);
    f.engine.startInventory();

    // Inject ENOSPC into the copy path (simulated disk exhaustion).
    fs.copyFileSync = () => {
      const error = new Error('No space left on device');
      error.code = 'ENOSPC';
      throw error;
    };
    const r = f.engine.copyNextBatch({ limitBytes: 64 * 1024 * 1024 });
    assert.equal(r.state, 'low_space');
    assert.ok(f.engine.status().error && f.engine.status().error.startsWith('LOW_SPACE'));
    assert.equal(f.engine.status().state, 'low_space');

    // The incomplete temp file for the current attempt is cleaned up.
    const stagingRoot = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME);
    const temps = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.tmp')) temps.push(full);
      }
    })(stagingRoot);
    assert.deepEqual(temps, [], 'no leftover temp files after ENOSPC');
  } finally {
    fs.copyFileSync = originalCopyFileSync;
    cleanup(f);
  }
});

test('21 staging cleanup after done + bounded manifest retention', () => {
  const f = makeFixture();
  try {
    const stagingRoot = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME);

    // Job 1 completes fully; its staging dir must be removed.
    f.insertLegacy(2, 'j1.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    const cut1 = f.engine.cutover();
    assert.equal(cut1.state, 'done');
    assert.ok(!fs.existsSync(path.join(stagingRoot, cut1.jobId)), 'done job staging cleaned');
    const doneId = cut1.jobId;

    // Job 4 completes fully (second done job; will survive retention).
    f.insertLegacy(2, 'j4.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    const cut4 = f.engine.cutover();
    assert.equal(cut4.state, 'done');
    assert.ok(!fs.existsSync(path.join(stagingRoot, cut4.jobId)), 'second done job staging cleaned');
    const doneIdNew = cut4.jobId;

    // Job 5 completes then rolls back (recoverable path preserved).
    f.insertLegacy(2, 'j5.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    const cut5 = f.engine.cutover();
    f.engine.rollback();
    assert.ok(fs.existsSync(path.join(stagingRoot, cut5.jobId)), 'rolled-back job staging preserved');

    // Job 2 fails (tampered staged file); its staging must be preserved.
    f.insertLegacy(2, 'j2.bin', 2048);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    const job2 = f.engine._currentJob(['verifying', 'copying']);
    fs.writeFileSync(path.join(stagingRoot, job2.id, 'u2/DUMP/j2.bin'), Buffer.alloc(16, 0xcc));
    assert.throws(() => f.engine.verifyStaged(), /hash mismatch/);
    assert.equal(f.engine.status().state, 'failed');
    assert.ok(fs.existsSync(path.join(stagingRoot, job2.id)), 'failed job staging preserved');

    // Retention: keep only the most recent 1 done job -> prunes job 1 only.
    const pruned = f.engine.retainCompletedJobs({ keep: 1 });
    assert.equal(pruned.pruned, 1);
    assert.equal(pruned.kept, 1);
    const remainingDone = f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='done'").get().c;
    assert.equal(remainingDone, 1);
    const keptDone = f.db.prepare("SELECT id FROM migration_jobs WHERE state='done'").get().id;
    assert.notEqual(keptDone, doneId, 'oldest done pruned, newest kept');
    assert.equal(keptDone, doneIdNew, 'job 4 kept');
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='failed'").get().c, 1);
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='rolled_back'").get().c, 1);
  } finally { cleanup(f); }
});

test('22 crash-seam injection converges on resume', () => {
  const seams = [
    { name: 'afterDestRename', when: 'cutover' },
    { name: 'afterDbUpdate', when: 'cutover' },
    { name: 'afterBind', when: 'cutover' },
    { name: 'afterRollbackMove', when: 'rollback' },
    { name: 'afterRollbackRow', when: 'rollback' },
  ];
  for (const seam of seams) {
    const f = makeFixture();
    let injected = false;
    try {
      f.insertLegacy(2, `${seam.name}.bin`, 4096);
      const engine = new DataMigrationEngine({
        db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
        hooks: {
          [seam.name]: () => {
            if (!injected) {
              injected = true;
              throw new Error(`simulated ${seam.name} interruption`);
            }
          },
        },
      });
      engine.startInventory();
      engine.copyNextBatch();
      engine.verifyStaged();

      if (seam.when === 'cutover') {
        assert.throws(() => engine.cutover(), /simulated/);
        // Fresh engine converges (no duplicate files, no lost data).
        const h = new DataMigrationEngine({ db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot });
        const cut = h.cutover();
        assert.equal(cut.state, 'done');
        assert.equal(cut.applied, 1);
        assert.ok(fs.existsSync(f.subtreeAbs(2, `${seam.name}.bin`)));
        const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get(`${seam.name}.bin`);
        assert.equal(row.storage_root, 'subtree');
      } else {
        engine.cutover();
        assert.throws(() => engine.rollback(), /simulated/);
        const h = new DataMigrationEngine({ db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot });
        const rb = h.rollback();
        assert.equal(rb.state, 'rolled_back');
        assert.equal(rb.conflicts, 0);
        const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get(`${seam.name}.bin`);
        assert.equal(row.storage_root, 'legacy');
        assert.ok(fs.existsSync(path.join(f.activeRoot, `${seam.name}.bin`)), 'legacy original intact');
      }
      assert.ok(injected, `seam ${seam.name} actually injected`);
    } finally { cleanup(f); }
  }
});

test('23 device probe: same-device verification leaves no scratch files', () => {
  const f = makeFixture();
  try {
    assert.equal(sameDevice(f.activeRoot, path.dirname(f.activeRoot)), true);
    const before = fs.readdirSync(f.activeRoot).filter(n => n.startsWith('.dumpbox-devprobe-'));
    sameDevice(f.activeRoot, path.dirname(f.activeRoot));
    sameDevice(f.activeRoot, f.trashRoot);
    const after = fs.readdirSync(f.activeRoot).filter(n => n.startsWith('.dumpbox-devprobe-'));
    assert.deepEqual(after, before, 'no scratch files left behind');
    assert.equal(typeof probeDeviceId(f.activeRoot), 'number');
  } finally { cleanup(f); }
});

test('24 staging must be same device (fail closed)', () => {
  const f = makeFixture();
  try {
    assert.throws(() => new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      deviceProbe: () => false,
    }), /same filesystem/);
    // The failed constructor must not have created any job or manifest state.
    const jobs = f.db.prepare('SELECT COUNT(*) c FROM migration_jobs').get().c;
    assert.equal(jobs, 0, 'no job created when probe fails');
  } finally { cleanup(f); }
});

test('25 no-replace publish preserves unrelated destination (race)', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'race.bin', 4096);
    let inserted = false;
    const engine = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      hooks: {
        beforePublish: () => {
          if (!inserted) {
            inserted = true;
            // An unrelated file appears precisely between the destination
            // pre-check and publication.
            fs.mkdirSync(path.dirname(f.subtreeAbs(2, 'race.bin')), { recursive: true });
            fs.writeFileSync(f.subtreeAbs(2, 'race.bin'), fixedBytes(4096, 99));
          }
        },
      },
    });
    engine.startInventory();
    engine.copyNextBatch();
    engine.verifyStaged();
    let cutErr = null;
    try { engine.cutover(); } catch (error) { cutErr = error; }
    assert.ok(cutErr, 'cutover throws on unapplied conflict');
    assert.match(cutErr.message, /unapplied items/);
    assert.equal(engine.status().state, 'failed');
    const report = engine.fullReport();
    const item = report.items.find(i => i.srcRel === 'race.bin');
    assert.equal(item.state, 'conflict');
    assert.ok(item.reason.includes('Destination appeared'), item.reason);
    assert.equal(shaOf(fs.readFileSync(f.subtreeAbs(2, 'race.bin'))), shaOf(fixedBytes(4096, 99)), 'unrelated destination byte-identical');
    const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('race.bin');
    assert.equal(row.storage_root, 'legacy', 'row untouched');
    const stagingJobDir = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME, engine.status().id);
    assert.ok(fs.existsSync(path.join(stagingJobDir, 'u2/DUMP/race.bin')), 'staged data preserved after conflict');
  } finally { cleanup(f); }
});

test('26 lock heartbeat prevents TTL steal; ownership loss aborts', () => {
  const f = makeFixture();
  let clock = 100000;
  const ttl = 50;
  try {
    f.insertLegacy(2, 'hb.bin', 4096);
    const engA = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      lockTtlMs: ttl, nowFn: () => clock,
    });
    engA.startInventory();
    const job = engA._currentJob(['copying']);
    const lockA = engA._acquireJobLock(job.id);
    assert.ok(lockA.acquired);

    // A runs longer than the TTL but renews at a checkpoint.
    clock += 40;
    engA._checkpoint(job.id, lockA.owner);
    const engB = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      lockTtlMs: ttl, nowFn: () => clock,
    });
    const r = engB.copyNextBatch();
    assert.equal(r.busy, true, 'second worker stays busy while first renews');

    // Renewal again at t=100080 (expiry would be t=100130).
    clock += 40;
    assert.ok(engA._renewJobLock(job.id, lockA.owner), 'renewal succeeds while owning');

    // Simulate a crash: no further renewal; after TTL the lock is stealable.
    clock += 120;
    const r2 = engB.copyNextBatch();
    assert.equal(r2.busy, false, 'stale lock stolen only after no-renewal expiry');
    assert.throws(() => engA._checkpoint(job.id, lockA.owner), /lock ownership lost/);
  } finally { cleanup(f); }
});

test('27 atomic job creation across separate connections', () => {
  const f = makeFixture();
  let db2 = null;
  try {
    f.insertLegacy(2, 'c1.bin', 2048);
    db2 = new Database(path.join(f.root, 'data', 'dumpbox.db'));
    configureConnection(db2);
    const eng2 = new DataMigrationEngine({
      db: db2, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
    });
    const first = f.engine.startInventory();
    assert.equal(first.alreadyExists, false);
    const second = eng2.startInventory();
    assert.equal(second.alreadyExists, true, 'losing worker sees existing job');
    const jobs = f.db.prepare('SELECT COUNT(*) c FROM migration_jobs').get().c;
    assert.equal(jobs, 1, 'only one job created');
  } finally {
    if (db2) db2.close();
    cleanup(f);
  }
});

test('28 retention protects newest done job; never prunes recoverable states', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'r1.bin', 1024);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();
    f.insertLegacy(2, 'r4.bin', 1024);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();

    let ret = f.engine.retainCompletedJobs({ keep: 0 });
    assert.equal(ret.pruned, 1, 'newest protected; only older done pruned');
    assert.equal(ret.kept, 1);
    const rb = f.engine.rollback();
    assert.equal(rb.state, 'rolled_back', 'protected newest still rollback-available');
    assert.equal(rb.applied, 1);

    f.insertLegacy(2, 'r5.bin', 1024);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    f.engine.cutover();
    const doneBefore = f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='done'").get().c;
    assert.equal(doneBefore, 1);
    ret = f.engine.retainCompletedJobs({ keep: 0, protectNewest: false });
    assert.equal(ret.pruned, doneBefore, 'all done jobs pruned when newest unprotected');
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='done'").get().c, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='rolled_back'").get().c, 1, 'rolled-back job never pruned');
    assert.equal(f.db.prepare("SELECT COUNT(*) c FROM migration_jobs WHERE state='failed'").get().c, 0);
  } finally { cleanup(f); }
});

test('29 cleanup refuses substituted symlink job staging', () => {
  const f = makeFixture();
  try {
    f.insertLegacy(2, 'cl.bin', 1024);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    const cut = f.engine.cutover();
    const jobDir = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME, cut.jobId);
    assert.ok(!fs.existsSync(jobDir), 'done job staging already cleaned');
    const outside = path.join(f.root, 'outside-target');
    fs.mkdirSync(outside);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.rmSync(jobDir, { recursive: true });
    fs.symlinkSync(outside, jobDir);
    const job = f.engine._loadJob(cut.jobId);
    assert.throws(() => f.engine._cleanupJobStaging(job, { onlyWhenDone: false }), /unsafe|escapes|changed/);
    assert.ok(fs.lstatSync(jobDir).isSymbolicLink(), 'symlink preserved');
  } finally { cleanup(f); }
});

test('30 cross-device publish unsupported: no destination created', () => {
  const f = makeFixture();
  const origLink = fs.linkSync;
  try {
    f.insertLegacy(2, 'xd.bin', 4096);
    f.engine.startInventory();
    f.engine.copyNextBatch();
    f.engine.verifyStaged();
    fs.linkSync = () => {
      const e = new Error('Invalid cross-device link');
      e.code = 'EXDEV';
      throw e;
    };
    assert.throws(() => f.engine.cutover(), /publication unsupported/);
    assert.ok(!fs.existsSync(f.subtreeAbs(2, 'xd.bin')), 'no partial/public destination');
    const row = f.db.prepare('SELECT storage_root FROM files WHERE stored_name=?').get('xd.bin');
    assert.equal(row.storage_root, 'legacy', 'row untouched');
    const stagingJobDir = path.join(path.dirname(f.activeRoot), STAGING_DIR_NAME, f.engine.status().id);
    assert.ok(fs.existsSync(path.join(stagingJobDir, 'u2/DUMP/xd.bin')), 'staged data preserved');
  } finally {
    fs.linkSync = origLink;
    cleanup(f);
  }
});

test('31 guarded job-row write rejects stale owner (M1)', () => {
  const f = makeFixture();
  let clock = 100000;
  const ttl = 50;
  try {
    f.insertLegacy(2, 'm1.bin', 2048);
    const engA = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      lockTtlMs: ttl, nowFn: () => clock,
    });
    engA.startInventory();
    const job = engA._currentJob(['copying']);
    const lockA = engA._acquireJobLock(job.id);
    assert.ok(lockA.acquired);

    // A's lock expires; worker B steals the job.
    clock += 200;
    const engB = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      lockTtlMs: ttl, nowFn: () => clock,
    });
    const lockB = engB._acquireJobLock(job.id);
    assert.ok(lockB.acquired);
    assert.notEqual(lockB.owner, lockA.owner);

    // A attempts an operation that reaches a guarded job-row write.
    const loaded = engA._loadJob(job.id);
    assert.throws(
      () => engA._saveJob(loaded, { stateOverride: 'failed', lockOwner: lockA.owner }),
      LockLostError,
      'stale worker must not persist after losing the lock'
    );

    // B's job row is unchanged and still owned by B.
    const row = f.db.prepare('SELECT state,lock_owner,lock_taken_at FROM migration_jobs WHERE id=?').get(job.id);
    assert.equal(row.state, 'copying');
    assert.equal(row.lock_owner, lockB.owner);

    // B can still proceed normally afterwards.
    engB._releaseJobLock(job.id, lockB.owner);
    const r = engB.copyNextBatch();
    assert.equal(r.busy, false);
  } finally { cleanup(f); }
});

test('32 staging probe targets the staging path itself when it exists (M2)', () => {
  const f = makeFixture();
  try {
    const altStaging = path.join(f.root, 'alt-staging');
    fs.mkdirSync(altStaging);

    // The parent device probe would pass, but the staging path itself reports
    // a different device → construction must fail closed, leaving contents
    // untouched.
    fs.writeFileSync(path.join(altStaging, 'marker'), Buffer.alloc(0));
    assert.throws(() => new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      stagingRoot: altStaging,
      deviceProbe: (a, b) => (b === altStaging ? false : true),
    }), /same filesystem/);
    assert.ok(fs.existsSync(path.join(altStaging, 'marker')), 'staging contents untouched on failed construction');

    // Control: the real same-device probe still constructs fine.
    const e = new DataMigrationEngine({
      db: f.db, audit: f.audit, activeRoot: f.activeRoot, trashRoot: f.trashRoot,
      stagingRoot: altStaging,
    });
    assert.ok(e);
    assert.ok(fs.existsSync(path.join(altStaging, 'marker')), 'marker preserved by successful construction');
  } finally { cleanup(f); }
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error('  ' + (error.stack || error.message).split('\n').join('\n  '));
    }
  }

  if (failed) {
    console.error(`\n${failed} test(s) failed`);
    process.exit(1);
  }
  console.log(`\nAll ${tests.length} data-migration tests passed.`);
})();
