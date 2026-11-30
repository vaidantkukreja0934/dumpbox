'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler } = require('../backend/core/storage-reconciler');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-reconciler-'));
const filename = path.join(root, 'reconcile.db');
const activeRoot = path.join(root, 'active');
// The share root is u<id>; the logical tree lives in its FILES/ directory.
const filesRoot = path.join(activeRoot, 'u1', 'FILES');
fs.mkdirSync(filesRoot, { recursive: true });

const auditEvents = [];
const audit = { record: (_req, event) => { auditEvents.push(event); } };

async function main() {
  const db = new Database(filename);
  configureConnection(db);
  try {
    runMigrations(db);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('recon-admin', 'test-hash', 'ADMIN', 10000);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('recon-user', 'test-hash', 'USER', 10000);

    const reconciler = new StorageReconciler({ db, audit, activeRoot, intervalMs: 60 * 1000 });
    assert.equal(reconciler.adminId(), 1, 'first admin is the reconciler owner');

    // Age files so the reconciler's stable-file gate does not defer them.
    const PAST = new Date(Date.now() - 10000);
    const age = file => fs.utimesSync(file, PAST, PAST);
    const noSmbRows = () => {
      const folders = db.prepare("SELECT COUNT(*) n FROM folders WHERE path='@smb' OR path LIKE '@smb/%'").get().n;
      const files = db.prepare("SELECT COUNT(*) n FROM files WHERE folder='@smb' OR folder LIKE '@smb/%'").get().n;
      assert.equal(folders, 0, 'no @smb folder rows');
      assert.equal(files, 0, 'no @smb file rows');
    };

    // ---- Share-root entries are relocated into FILES/ (B1) ----
    fs.writeFileSync(path.join(activeRoot, 'u1', 'root-photo.jpg'), 'photo');
    age(path.join(activeRoot, 'u1', 'root-photo.jpg'));
    const rootFolder = path.join(activeRoot, 'u1', 'root-folder');
    fs.mkdirSync(rootFolder);
    fs.writeFileSync(path.join(rootFolder, 'inner.txt'), 'inner');
    age(path.join(rootFolder, 'inner.txt'));
    let summary = await reconciler.scan();
    assert.ok(
      summary.relocated.some(rel => rel.includes('root-photo.jpg')),
      'share-root file relocated into FILES'
    );
    assert.ok(fs.existsSync(path.join(filesRoot, 'root-photo.jpg')), 'file now lives in FILES/');
    assert.ok(!fs.existsSync(path.join(activeRoot, 'u1', 'root-photo.jpg')), 'share root no longer holds the file');
    assert.ok(fs.existsSync(path.join(filesRoot, 'root-folder', 'inner.txt')), 'share-root folder moved with contents');
    const photoRow = db.prepare('SELECT folder,user_id FROM files WHERE stored_name=?').get('root-photo.jpg');
    assert.ok(photoRow, 'relocated file registered');
    assert.equal(photoRow.folder, '', 'relocated file sits at the logical root');
    assert.equal(photoRow.user_id, 1, 'relocated file owned by the share owner');
    const innerRow = db.prepare('SELECT folder FROM files WHERE stored_name=?').get('inner.txt');
    assert.equal(innerRow.folder, 'root-folder', 'relocated folder keeps its hierarchy');
    noSmbRows();

    // Collisions are reported and never overwrite an existing FILES/ entry.
    // The share root is locked 0500 by the SMB root guard, so temporarily
    // unlock it to simulate a legacy SMB entry at the root; scan() re-locks.
    fs.chmodSync(path.join(activeRoot, 'u1'), 0o700);
    fs.writeFileSync(path.join(activeRoot, 'u1', 'collide.txt'), 'share-root copy');
    fs.writeFileSync(path.join(filesRoot, 'collide.txt'), 'existing copy');
    summary = await reconciler.scan();
    assert.ok(summary.errors.some(m => m.includes('collide.txt')), 'collision reported');
    assert.equal(fs.readFileSync(path.join(activeRoot, 'u1', 'collide.txt'), 'utf8'), 'share-root copy', 'source left in place');
    assert.equal(fs.readFileSync(path.join(filesRoot, 'collide.txt'), 'utf8'), 'existing copy', 'existing file untouched');
    fs.chmodSync(path.join(activeRoot, 'u1'), 0o700); // scan() re-locked the parent
    fs.unlinkSync(path.join(activeRoot, 'u1', 'collide.txt'));
    db.prepare("DELETE FROM import_errors WHERE stored_name='collide.txt'").run();

    // ---- Orphan file inside FILES/ (SMB upload) ----
    const orphanPath = path.join(filesRoot, 'smb-orphan.txt');
    fs.writeFileSync(orphanPath, 'hello from smb');
    age(orphanPath);
    summary = await reconciler.scan();
    assert.ok(summary.registered.some(rel => rel.includes('smb-orphan.txt')), 'orphan registered');
    let row = db.prepare('SELECT id,folder,user_id,size FROM files WHERE stored_name=?').get('smb-orphan.txt');
    assert.ok(row, 'row exists');
    assert.equal(row.folder, '', 'registered at the logical root');
    assert.equal(row.user_id, 1, 'owned by admin');
    assert.equal(row.size, 14);

    // A second scan is a no-op for the same file.
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'no duplicate registration');

    // Size change on disk is detected.
    fs.writeFileSync(orphanPath, 'hello from smb, now larger');
    age(orphanPath);
    summary = await reconciler.scan();
    assert.ok(summary.updated.some(rel => rel.includes('smb-orphan.txt')), 'size update detected');

    // A file deleted through SMB is removed from metadata. The absence must be
    // observed across two consecutive scans before a row is deleted.
    fs.unlinkSync(orphanPath);
    summary = await reconciler.scan();
    assert.equal(summary.removed.length, 0, 'first missing scan keeps the row');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM files WHERE stored_name=?').get('smb-orphan.txt').n, 1);
    summary = await reconciler.scan();
    assert.ok(summary.removed.some(rel => rel.includes('smb-orphan.txt')), 'deleted file metadata removed');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM files WHERE stored_name=?').get('smb-orphan.txt').n, 0);
    assert.ok(auditEvents.some(event => event.action === 'storage.reconcile.remove'), 'removal audited');

    // SMB-created directories keep their hierarchy in the folder model.
    fs.mkdirSync(path.join(filesRoot, 'meeting-notes'));
    const agendaPath = path.join(filesRoot, 'meeting-notes', 'agenda.txt');
    fs.writeFileSync(agendaPath, 'agenda');
    age(agendaPath);
    summary = await reconciler.scan();
    assert.ok(summary.registered.some(rel => rel.includes('meeting-notes/agenda.txt')), 'nested file registered');
    const folderRow = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get('meeting-notes', 1);
    assert.ok(folderRow, 'SMB-created directory row exists');
    const nested = db.prepare('SELECT folder FROM files WHERE stored_name=?').get('agenda.txt');
    assert.equal(nested.folder, 'meeting-notes', 'nested file stored under its directory');
    fs.unlinkSync(agendaPath);
    summary = await reconciler.scan();
    assert.equal(summary.removed.length, 0, 'first missing scan keeps nested row');
    summary = await reconciler.scan();
    assert.ok(summary.removed.some(rel => rel.includes('meeting-notes/agenda.txt')), 'nested delete removed');
    fs.rmdirSync(path.join(filesRoot, 'meeting-notes'));
    summary = await reconciler.scan();
    assert.equal(summary.errors.length, 0, 'empty removed directory produces no errors');
    assert.ok(summary.pruned.includes('meeting-notes'), 'empty removed directory row pruned');

    // C-12: empty-folder pruning must resolve the owner's physical subtree.
    // Two users own the same logical folder; only one directory is removed.
    const sharedFolder = 'shared-empty';
    const u1Dir = path.join(activeRoot, 'u1', 'FILES', sharedFolder);
    const u2Dir = path.join(activeRoot, 'u2', 'FILES', sharedFolder);
    fs.mkdirSync(u1Dir, { recursive: true });
    // A symlinked folder is deliberately skipped by the filesystem walk, so
    // pruning must resolve the owner's physical path itself.
    fs.mkdirSync(path.join(activeRoot, 'u2', 'FILES', 'shared-empty-target'), { recursive: true });
    fs.symlinkSync('shared-empty-target', u2Dir);
    for (const userId of [1, 2]) {
      db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
        .run(sharedFolder, sharedFolder, new Date(Date.now() - 10000).toISOString(), userId);
    }
    summary = await reconciler.scan();
    assert.equal(summary.errors.length, 0, 'multi-owner folder scan produces no errors');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM folders WHERE path=?').get(sharedFolder).n, 2,
      'both owners keep their folder while the directory exists');
    fs.rmdirSync(u1Dir);
    summary = await reconciler.scan();
    assert.equal(db.prepare('SELECT COUNT(*) n FROM folders WHERE path=? AND user_id=1').get(sharedFolder).n, 0,
      'removed empty folder is pruned for its owner');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM folders WHERE path=? AND user_id=2').get(sharedFolder).n, 1,
      'other owner\'s empty folder survives pruning');

    // Files owned by other users and present in the DB are left alone.
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id)
      VALUES('owned.bin','owned.bin',3,'application/octet-stream',?,'Documents',2)`).run(new Date().toISOString());
    const ownedPath = path.join(activeRoot, 'u2', 'FILES', 'Documents', 'owned.bin');
    fs.mkdirSync(path.dirname(ownedPath), { recursive: true });
    fs.writeFileSync(ownedPath, 'abc');
    age(ownedPath);
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'owned file not re-registered');
    assert.equal(summary.removed.length, 0, 'owned file not removed');

    // ---- Phase 2A identity: rename preserves the row id (inode map) ----
    const idPath = path.join(filesRoot, 'id-file.txt');
    fs.writeFileSync(idPath, 'identity');
    age(idPath);
    summary = await reconciler.scan();
    const identityRow = db.prepare('SELECT id,stored_name FROM files WHERE stored_name=?').get('id-file.txt');
    assert.ok(identityRow, 'identity file registered');
    fs.renameSync(idPath, path.join(filesRoot, 'id-file-renamed.txt'));
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'rename is not a new registration');
    assert.ok(summary.removed.every(rel => !rel.includes('id-file')), 'rename does not remove metadata');
    const renamedRow = db.prepare('SELECT id,stored_name FROM files WHERE id=?').get(identityRow.id);
    assert.equal(renamedRow.stored_name, 'id-file-renamed.txt', 'same row now carries new stored name');
    assert.ok(summary.updated.some(rel => rel.includes('id-file-renamed.txt')), 'rename recorded as update');

    // Edge: rename into a subdirectory must move the folder, not re-register.
    fs.mkdirSync(path.join(filesRoot, 'mobile'));
    fs.renameSync(path.join(filesRoot, 'id-file-renamed.txt'), path.join(filesRoot, 'mobile', 'id-file-renamed.txt'));
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'no duplicate registration after move');
    const movedRow = db.prepare('SELECT folder,stored_name FROM files WHERE id=?').get(identityRow.id);
    assert.equal(movedRow.folder, 'mobile', 'folder updated on rename into subdirectory');
    assert.equal(summary.registered.length, 0, 'no duplicate registration after move');

    // ---- Directory rename cascade (fs_dir_inodes) ----
    fs.mkdirSync(path.join(filesRoot, 'proj-a'));
    const notesPath = path.join(filesRoot, 'proj-a', 'notes.txt');
    fs.writeFileSync(notesPath, 'notes');
    age(notesPath);
    summary = await reconciler.scan();
    const projFolderRow = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get('proj-a', 1);
    assert.ok(projFolderRow, 'directory row exists before rename');
    fs.renameSync(path.join(filesRoot, 'proj-a'), path.join(filesRoot, 'proj-b'));
    summary = await reconciler.scan();
    const movedFolderRow = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get('proj-b', 1);
    assert.ok(movedFolderRow, 'directory row moved to new path');
    const noteRow = db.prepare('SELECT folder FROM files WHERE stored_name=?').get('notes.txt');
    assert.equal(noteRow.folder, 'proj-b', 'descendant file folder rewritten on directory move');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM folders WHERE path=? AND user_id=?').get('proj-a', 1).n, 0, 'old directory path row removed');

    // ---- Own-write filter: internal temporary files are never reconciled ----
    fs.writeFileSync(path.join(filesRoot, '.dumpbox-upload-pending-1-abc'), 'staged');
    fs.writeFileSync(path.join(filesRoot, '.dumpbox-replace-1-abc.tmp'), 'atomic');
    fs.writeFileSync(path.join(filesRoot, '.dumpbox-write-1-abc.tmp'), 'write');
    fs.mkdirSync(path.join(filesRoot, '.dumpbox-delete-pending'));
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'no internal temp files registered');
    assert.equal(summary.removed.length, 0, 'no internal temp files removed');

    // ---- Phase 2B: files under u<userId>/ belong to that user ----
    fs.mkdirSync(path.join(activeRoot, 'u2'), { recursive: true });
    fs.chmodSync(path.join(activeRoot, 'u2'), 0o700); // writable for root-entry simulation
    const u2Path = path.join(activeRoot, 'u2', 'userfile.bin');
    fs.writeFileSync(u2Path, 'subtree');
    age(u2Path);
    summary = await reconciler.scan();
    const subtreeRow = db.prepare('SELECT user_id,folder,storage_root FROM files WHERE stored_name=?').get('userfile.bin');
    assert.ok(subtreeRow, 'subtree file registered');
    assert.equal(subtreeRow.user_id, 2, 'owned by subtree user');
    assert.equal(subtreeRow.folder, '', 'share-root file maps to the logical root');
    assert.equal(subtreeRow.storage_root, 'subtree', 'marked subtree storage');
    assert.ok(fs.existsSync(path.join(activeRoot, 'u2', 'FILES', 'userfile.bin')), 'user share-root file relocated into its FILES/');

    // Quota overflow: registration fails and is reported, file stays on disk.
    db.prepare('UPDATE users SET quota_bytes=1 WHERE id=1').run();
    const bigPath = path.join(filesRoot, 'too-big.bin');
    fs.writeFileSync(bigPath, 'x'.repeat(100));
    age(bigPath);
    summary = await reconciler.scan();
    assert.ok(summary.registered.length === 0, 'over-quota file not registered');
    assert.ok(summary.errors.some(message => message.includes('too-big.bin')), 'over-quota error reported');
    assert.ok(fs.existsSync(bigPath), 'file stays on disk');

    db.prepare('UPDATE users SET quota_bytes=10000 WHERE id=1').run();
    summary = await reconciler.scan();
    assert.ok(summary.registered.some(rel => rel.includes('too-big.bin')), 'registration succeeds after quota restored');
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM import_errors WHERE stored_name=? AND resolved_at IS NULL').get('too-big.bin').n,
      0,
      'import error resolved after success'
    );

    // ---- Phase 2A: crash recovery — a fresh instance reconciles from disk
    // state (a stopped reconciler never loses or duplicates registrations) ----
    fs.chmodSync(path.join(activeRoot, 'u1'), 0o700); // root-entry simulation sees 0500
    const crashPath = path.join(activeRoot, 'u1', 'crash-extra.txt');
    fs.writeFileSync(crashPath, 'after-crash');
    age(crashPath);
    const second = new StorageReconciler({ db, audit, activeRoot, intervalMs: 60e3 });
    const resume = await second.scan();
    assert.equal(resume.registered.length, 1, 'new file registered by fresh instance');
    assert.ok(resume.registered.some(rel => rel.includes('crash-extra.txt')), 'crash file registered');
    const crashRow = db.prepare('SELECT user_id,folder,storage_root FROM files WHERE stored_name=?').get('crash-extra.txt');
    assert.equal(crashRow.user_id, 1, 'crash file owned by u1');
    assert.equal(crashRow.storage_root, 'subtree', 'crash file subtree storage');
    const dup = db.prepare('SELECT COUNT(*) AS c FROM files WHERE stored_name=?').get('crash-extra.txt');
    assert.equal(dup.c, 1, 'no duplicate registration after crash');
    second.stop();

    // ---- Phase 2 §7: reconciler edge cases ----
    const { spawnSync } = require('node:child_process');

    // 7.1 A row whose file is missing is never touched in the first scan.
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id)
      VALUES('ghost.txt','ghost.txt',5,'text/plain',?,'Documents',2)`).run(new Date().toISOString());
    summary = await reconciler.scan();
    assert.equal(summary.removed.length, 0, 'missing file is not removed on the first scan');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM files WHERE stored_name=?').get('ghost.txt').n, 1, 'ghost row intact');

    // 7.2 Symlinks (external and dangling) are skipped, never followed.
    fs.symlinkSync(path.join(root, 'outside-target'), path.join(filesRoot, 'outside-link'));
    fs.symlinkSync(path.join(filesRoot, 'does-not-exist'), path.join(filesRoot, 'dangling-link'));
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'symlinks not registered');
    assert.equal(summary.errors.length, 0, 'symlinks produce no errors');

    // 7.3 A FIFO is not a file and is ignored.
    const fifo = path.join(filesRoot, 'fifo-pipe');
    spawnSync('mkfifo', [fifo]);
    summary = await reconciler.scan();
    assert.equal(summary.registered.length, 0, 'FIFO not registered');
    assert.equal(summary.errors.length, 0, 'FIFO produces no errors');

    // 7.4 A permission-denied directory is skipped, not fatal; after restore
    // the same tree is reconciled normally.
    const lockedDir = path.join(filesRoot, 'locked-dir');
    fs.mkdirSync(lockedDir);
    const insidePath = path.join(lockedDir, 'inside.txt');
    fs.writeFileSync(insidePath, 'inside');
    age(insidePath);
    fs.chmodSync(lockedDir, 0o000);
    summary = await reconciler.scan();
    assert.ok(summary.skipped.some(rel => rel.includes('locked-dir')), 'unreadable dir skipped');
    fs.chmodSync(lockedDir, 0o700);
    summary = await reconciler.scan();
    assert.ok(summary.registered.some(rel => rel.includes('locked-dir/inside.txt')), 'after restore, dir reconciled');

    // 7.5 A file that disappears mid-scan is not registered (no phantom row).
    const flyaway = path.join(filesRoot, 'flyaway.txt');
    fs.writeFileSync(flyaway, 'poof');
    const realReaddir = fs.readdirSync;
    let patched = false;
    fs.readdirSync = function (dir, options) {
      const entries = realReaddir.call(fs, dir, options);
      if (!patched && String(dir) === filesRoot && entries.some(e => e.name === 'flyaway.txt')) {
        patched = true;
        try { fs.unlinkSync(flyaway); } catch {}
      }
      return entries;
    };
    try {
      summary = await reconciler.scan();
    } finally {
      fs.readdirSync = realReaddir;
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM files WHERE stored_name=?').get('flyaway.txt').n, 0, 'mid-scan disappearance leaves no row');

    // 7.6 Repeated scans are idempotent: a second full pass reports no
    // changes and never duplicates rows.
    const concurrentPath = path.join(filesRoot, 'concurrent.txt');
    fs.writeFileSync(concurrentPath, 'c');
    age(concurrentPath);
    const first = await reconciler.scan();
    assert.ok(first.registered.some(rel => rel.includes('concurrent.txt')), 'first scan registers file');
    const secondPass = await reconciler.scan();
    assert.equal(secondPass.registered.length, 0, 'second scan registers nothing');
    assert.equal(secondPass.removed.length, 0, 'second scan removes nothing');
    const count = db.prepare('SELECT COUNT(*) n FROM files WHERE stored_name=?').get('concurrent.txt').n;
    assert.equal(count, 1, 'repeated scans never duplicate rows');

    // 7.7 Missing storage root is reported as an error, never a throw.
    const shifted = path.join(root, 'active-moved');
    fs.renameSync(activeRoot, shifted);
    summary = await reconciler.scan();
    assert.ok(summary.errors.some(m => m.includes('Could not read storage root')), 'missing root reported');
    fs.renameSync(shifted, activeRoot);
    summary = await reconciler.scan();
    assert.equal(summary.errors.length, 0, 'after root restore, scan has no errors');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM files WHERE stored_name=?').get('concurrent.txt').n, 1, 'after root restore, row still present');

    // 7.8 Legacy '@smb' rows are pruned once nothing references them, and the
    // namespace never returns.
    db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
      .run('@smb', '@smb', new Date().toISOString(), 1);
    summary = await reconciler.scan();
    assert.ok(summary.pruned.includes('@smb'), 'stale @smb folder row pruned');
    noSmbRows();

    reconciler.stop();
    console.log('Storage reconciler tests passed: share-root relocation, collision safety, orphan registration, size updates, SMB-delete metadata removal, ownership isolation, quota enforcement, crash recovery, edge cases (ghost rows, symlinks, FIFO, locked dirs, mid-scan disappearance, concurrency, missing root, @smb pruning).');
  } finally {
    db.close();
  }
}

main()
  .then(() => {
    // Subtree parent is locked 0500 by the SMB root guard; unlock for teardown.
    for (const seg of ['u1', 'u2']) {
      try { fs.chmodSync(path.join(activeRoot, seg), 0o700); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  })
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
