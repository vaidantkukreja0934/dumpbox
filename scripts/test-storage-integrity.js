'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { inspectManagedStorage } = require('../backend/core/jobs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-integrity-'));
const filename = path.join(root, 'integrity.db');
const activeRoot = path.join(root, 'active');
const trashRoot = path.join(root, 'trash');
fs.mkdirSync(activeRoot, { recursive: true });
fs.mkdirSync(trashRoot, { recursive: true });

function insertRow(db, { name, size = 3, userId = 1, storageRoot = 'subtree', trashed = false }) {
  db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root,trashed_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    name, name, size, 'application/octet-stream', new Date().toISOString(),
    '@smb', userId, storageRoot, trashed ? new Date().toISOString() : null
  );
}

async function main() {
  const db = new Database(filename);
  configureConnection(db);
  try {
    runMigrations(db);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('int-admin', 'test-hash', 'ADMIN', 100000);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('int-user', 'test-hash', 'USER', 100000);

    // 1 + 2. Valid subtree files for user A (id 1) and user B (id 2) are present.
    const u1 = path.join(activeRoot, 'u1');
    const u2 = path.join(activeRoot, 'u2');
    fs.mkdirSync(u1, { recursive: true });
    fs.mkdirSync(u2, { recursive: true });
    fs.mkdirSync(path.join(u1, 'FILES'), { recursive: true });
    fs.mkdirSync(path.join(u2, 'FILES'), { recursive: true });
    fs.writeFileSync(path.join(u1, 'FILES', 'a.bin'), 'AAA');
    fs.writeFileSync(path.join(u2, 'FILES', 'b.bin'), 'BBB');
    insertRow(db, { name: 'a.bin', size: 3, userId: 1 });
    insertRow(db, { name: 'b.bin', size: 3, userId: 2 });

    let counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.missing, 0, 'valid subtree files are present');
    assert.equal(counts.unsafe, 0, 'user subtree directories are not unsafe');
    assert.equal(counts.issues, 0, 'clean storage has no issues');

    // 3. A missing file is still reported as missing.
    insertRow(db, { name: 'gone.bin', size: 3, userId: 1 });
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.missing, 1, 'missing subtree file reported missing');

    // 4. A row owned by user A cannot resolve into user B's subtree.
    //    'shared.bin' exists physically only inside u2, while its row belongs to u1.
    fs.writeFileSync(path.join(u2, 'FILES', 'shared.bin'), 'XYZ');
    insertRow(db, { name: 'shared.bin', size: 3, userId: 1 });
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.missing, 2, 'user A row does not resolve into user B subtree');
    assert.equal(counts.orphan, 0, 'physical u2 file matches its global unique stored name');

    // 5. Legitimate u<id>/ directories are recognized (covered above: unsafe=0
    //    while u1+u2 exist). Re-assert with an extra empty owner directory.
    fs.mkdirSync(path.join(activeRoot, 'u9'), { recursive: true });
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.unsafe, 0, 'legitimate owner directories are not unsafe');

    // 6. Genuinely unsafe paths remain detected.
    fs.mkdirSync(path.join(activeRoot, 'misc')); // stray non-owner directory
    fs.symlinkSync(path.join(u1, 'FILES', 'a.bin'), path.join(u1, 'evil.txt')); // symlink file
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.unsafe, 2, 'stray directory and subtree symlink reported unsafe');

    // Cleanup unsafe fixtures before the legacy-behavior assertions.
    fs.unlinkSync(path.join(u1, 'evil.txt'));
    fs.rmdirSync(path.join(activeRoot, 'misc'));

    // 7. Existing integrity behavior stays intact for legacy rows and top-level scans.
    fs.writeFileSync(path.join(activeRoot, 'legacy.bin'), 'LEG');
    insertRow(db, { name: 'legacy.bin', size: 3, userId: 1, storageRoot: 'legacy' });
    insertRow(db, { name: 'legacy-missing.bin', size: 3, userId: 2, storageRoot: 'legacy' });
    fs.writeFileSync(path.join(activeRoot, 'orphan.bin'), 'ORP');
    insertRow(db, { name: 'orphan.bin', size: 3, userId: 1, storageRoot: 'legacy' });
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.missing, 3, 'legacy missing row still reported missing');
    assert.equal(counts.orphan, 0, 'top-level file matches its legacy row');
    assert.equal(counts.unsafe, 0, 'no new unsafe entries from legacy fixtures');

    fs.unlinkSync(path.join(activeRoot, 'orphan.bin'));
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.missing, 4, 'deleted legacy file reported missing');
    assert.equal(counts.orphan, 0, 'removed file leaves no orphan on disk');

    fs.writeFileSync(path.join(activeRoot, 'stray.bin'), 'STRAY');
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.orphan, 1, 'genuine top-level orphan detected');

    // Trash area uses the same owner-aware resolution.
    const trashU1 = path.join(trashRoot, 'u1');
    fs.mkdirSync(trashU1, { recursive: true });
    fs.writeFileSync(path.join(trashU1, 'a.bin'), 'AAA');
    insertRow(db, { name: 'a.bin', size: 3, userId: 1, trashed: true });
    counts = await inspectManagedStorage(db, { activeRoot, trashRoot });
    assert.equal(counts.missing, 4, 'trashed subtree file resolves inside trash owner subtree');
    assert.equal(counts.unsafe, 0, 'trash owner directory is safe');

    console.log('Storage integrity tests passed: owner-aware subtree resolution, missing detection, cross-user isolation, unsafe detection, legacy behavior, trash resolution.');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
