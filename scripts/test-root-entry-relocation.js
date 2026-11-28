'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Isolated tests for StorageReconciler.normalizeRootEntries().
 *
 * Uses disposable SQLite + filesystem fixtures only — never the live storage
 * tree. Verifies exactly which share-root entries are relocated, which are
 * skipped, which collisions are left untouched, and how a failed rename is
 * reported. Cross-user isolation and overwrite protection are asserted.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler } = require('../backend/core/storage-reconciler');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-root-relocation-'));
const activeRoot = path.join(root, 'active');
const u1 = path.join(activeRoot, 'u1');
const u2 = path.join(activeRoot, 'u2');
const files1 = path.join(u1, 'FILES');
const files2 = path.join(u2, 'FILES');
for (const dir of [files1, files2]) fs.mkdirSync(dir, { recursive: true });

const auditEvents = [];
const audit = { record: (_req, event) => { auditEvents.push(event); } };
const db = new Database(path.join(root, 'test.db'));
configureConnection(db);
runMigrations(db);
db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
  .run('admin', 'hash', 'ADMIN', 1000000);
db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
  .run('other', 'hash', 'USER', 1000000);

const reconciler = new StorageReconciler({ db, audit, activeRoot, intervalMs: 60000 });
const PAST = new Date(Date.now() - 10000);
const age = p => fs.utimesSync(p, PAST, PAST);
// The reconciler locks each user subtree parent to 0500 (SMB root guard).
// Unlock before writing fixtures directly into a share root; scan() re-locks.
const unlock = d => { try { fs.chmodSync(d, 0o700); } catch {} };
const set = (p, content) => { unlock(path.dirname(p)); fs.writeFileSync(p, content); age(p); return p; };

async function main() {
  try {
    // ---- 1. unexpected directory (arbitrary name) is relocated with contents ----
    const oddDir = path.join(u1, 'Unexpected_42');
    unlock(u1);
    fs.mkdirSync(oddDir);
    set(path.join(oddDir, 'nested.bin'), 'nested-data');
    let summary = await reconciler.scan();
    assert.ok(summary.relocated.some(r => r.includes('Unexpected_42')), 'unexpected dir relocated');
    assert.ok(fs.existsSync(path.join(files1, 'Unexpected_42', 'nested.bin')), 'dir + contents moved into FILES');
    assert.ok(!fs.existsSync(oddDir), 'source directory gone');
    const nested = db.prepare('SELECT folder,user_id FROM files WHERE stored_name=?').get('nested.bin');
    assert.equal(nested.folder, 'Unexpected_42', 'logical folder matches relocated dir');
    assert.equal(nested.user_id, 1, 'relocated dir stays with its owner');

    // ---- 2. symlinks are skipped entirely (never relocated, never followed) ----
    const outside = set(path.join(root, 'outside-target.txt'), 'outside');
    const link = path.join(u1, 'link-to-outside');
    unlock(u1);
    fs.symlinkSync(outside, link);
    const dangling = path.join(u1, 'dangling-link');
    fs.symlinkSync(path.join(u1, 'nope'), dangling);
    summary = await reconciler.scan();
    assert.ok(!summary.relocated.some(r => r.includes('link-to-outside')), 'symlink not relocated');
    assert.ok(!summary.relocated.some(r => r.includes('dangling-link')), 'dangling symlink not relocated');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'symlink untouched at share root');
    assert.ok(fs.existsSync(outside), 'symlink target untouched');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM files WHERE folder LIKE 'dangling%'").get().n, 0, 'no row for symlink');

    // ---- 3. dot-prefixed entries are skipped (internal/recycle state) ----
    set(path.join(u1, '.hidden.txt'), 'hidden');
    summary = await reconciler.scan();
    assert.ok(!summary.relocated.some(r => r.includes('.hidden.txt')), 'hidden entry not relocated');
    assert.ok(fs.existsSync(path.join(u1, '.hidden.txt')), 'hidden entry left in place');

    // ---- 4. directory collision: source left untouched, never overwritten ----
    const shareDir = path.join(u1, 'collide-dir');
    unlock(u1);
    fs.mkdirSync(shareDir);
    set(path.join(shareDir, 'from-share.txt'), 'share copy');
    fs.mkdirSync(path.join(files1, 'collide-dir'), { recursive: true });
    set(path.join(files1, 'collide-dir', 'existing.txt'), 'existing copy');
    summary = await reconciler.scan();
    assert.ok(summary.errors.some(m => m.includes('collide-dir')), 'directory collision reported');
    assert.ok(fs.existsSync(path.join(shareDir, 'from-share.txt')), 'source dir left in place');
    assert.equal(fs.readFileSync(path.join(files1, 'collide-dir', 'existing.txt'), 'utf8'), 'existing copy', 'existing target untouched');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM files WHERE stored_name='from-share.txt'").get().n, 0, 'colliding source not registered');

    // ---- 5. cross-user isolation: u2 entry relocates into u2/FILES only ----
    set(path.join(u2, 'other-root.txt'), 'u2 data');
    summary = await reconciler.scan();
    assert.ok(summary.relocated.some(r => r.includes('u2/other-root.txt')), 'u2 entry relocated');
    assert.ok(fs.existsSync(path.join(files2, 'other-root.txt')), 'u2 entry in u2/FILES');
    assert.ok(!fs.existsSync(path.join(files1, 'other-root.txt')), 'u2 entry NOT in u1/FILES');
    const otherRow = db.prepare('SELECT user_id,folder FROM files WHERE stored_name=?').get('other-root.txt');
    assert.equal(otherRow.user_id, 2, 'u2 entry owned by u2');

    // ---- 6. failed relocation: rename error reported, source preserved ----
    // Running unprivileged: removing write permission on FILES makes the
    // rename into it fail. (If tests run as root, skip this case explicitly.)
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      fs.chmodSync(files1, 0o500);
      try {
        const blocked = set(path.join(u1, 'blocked.txt'), 'blocked');
        summary = await reconciler.scan();
        assert.ok(summary.errors.some(m => m.includes('Could not relocate') && m.includes('blocked.txt')), 'failed relocation reported');
        assert.ok(fs.existsSync(blocked), 'source file preserved after failure');
        assert.equal(fs.readFileSync(blocked, 'utf8'), 'blocked', 'source content unchanged');
        assert.ok(!fs.existsSync(path.join(files1, 'blocked.txt')), 'no partial copy at destination');
        const errRow = db.prepare("SELECT COUNT(*) n FROM import_errors WHERE stored_name='blocked.txt'").get().n;
        assert.equal(errRow, 0, 'relocation failure is not misreported as a collision');
      } finally {
        fs.chmodSync(files1, 0o700);
      }
    } else {
      console.log('SKIP failed-relocation permission case: tests running as root');
    }

    console.log('Root-entry relocation tests passed: arbitrary dirs, symlinks, hidden entries, collisions (never overwrite), cross-user isolation, failed-rename reporting.');
  } finally {
    db.close();
    for (const seg of ['u1', 'u2']) {
      try { fs.chmodSync(path.join(root, 'active', seg), 0o700); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
