'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// m03392 Phase C — the SMB/storage contract in one place.
//
// Every assertion below corresponds to a numbered requirement of the iPad
// root-cause repair task. Samba-level items (effective globals, Movies
// isolation, include idempotence) are additionally covered by
// scripts/test-smb-include.js and scripts/test-smb-include-helper.sh; the
// vfs_recycle -> Trash cycle by scripts/test-smb-recycle-cycle.sh; cross
// protocol upload/WebDAV parity by scripts/test-cross-protocol-ownership.js
// and scripts/test-webdav.js. This suite proves the storage model those
// suites rely on.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler } = require('../backend/core/storage-reconciler');
const ownership = require('../backend/core/storage-ownership');
const { placeGlobalInclude } = require('../backend/core/smb-include');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-contract-'));
const activeRoot = path.join(root, 'active');
const u1 = path.join(activeRoot, 'u1');
const u1Files = path.join(u1, 'FILES');
const u1Dump = path.join(u1, 'DUMP');

const PAST = new Date(Date.now() - 10000);
const age = file => fs.utimesSync(file, PAST, PAST);
const write = (file, body = 'x') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  age(file);
};

// Mirrors the web UI folder listing rules in backend/core/folders.js.
const INTERNAL = '@smb';
const isInternal = p => p === INTERNAL || p.startsWith(`${INTERNAL}/`);
function webView(db, userId, current = '') {
  const folders = db.prepare('SELECT name,path FROM folders WHERE user_id=? ORDER BY name').all(userId)
    .filter(f => !isInternal(f.path) && f.path !== '@dump') // virtual DUMP root is not a user folder
    .filter(f => {
      const rest = current ? f.path.slice(current.length + 1) : f.path;
      return f.path.startsWith(current) && rest && !rest.includes('/');
    });
  const files = db.prepare('SELECT stored_name,folder FROM files WHERE user_id=? AND trashed_at IS NULL').all(userId)
    .filter(f => f.folder === current);
  return { folders: folders.map(f => f.name), files: files.map(f => f.stored_name) };
}

const noInternalRows = db => {
  const bad = db.prepare("SELECT COUNT(*) AS c FROM folders WHERE path='@smb' OR path LIKE '@smb/%'").get().c
    + db.prepare("SELECT COUNT(*) AS c FROM files WHERE folder='@smb' OR folder LIKE '@smb/%'").get().c;
  assert.equal(bad, 0, 'no @smb rows may exist');
};

async function main() {
  const db = new Database(path.join(root, 'contract.db'));
  configureConnection(db);
  try {
    runMigrations(db);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('contract-admin', 'test-hash', 'ADMIN', 1000000);
    db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
      .run('contract-user', 'test-hash', 'USER', 1000000);

    // ---- SMB creates a full tree through the share root ------------------
    fs.mkdirSync(u1Dump, { recursive: true });
    write(path.join(u1Dump, 'dumped.png'));
    write(path.join(u1Files, 'Photos', '2026', 'trip.jpg'));
    write(path.join(u1Files, 'Clients', 'Acme', 'report.pdf'));
    write(path.join(u1, 'root-note.txt'), 'share root');        // file at share root
    write(path.join(u1, 'Archive', 'old.bin'), 'old');          // folder at share root
    write(path.join(u1Dump, 'nested', 'deep.txt'));             // nested inside DUMP

    const rootFileIno = fs.statSync(path.join(u1, 'root-note.txt')).ino;
    const reconciler = new StorageReconciler({ db, audit: null, activeRoot, intervalMs: 60000 });

    const first = await reconciler.scan();
    assert.deepEqual(first.errors, [], 'no errors on a clean tree');

    // 1. Share root exposes exactly DUMP and FILES (after relocation).
    const topLevel = fs.readdirSync(u1).filter(n => !n.startsWith('.')).sort();
    assert.deepEqual(topLevel, ['DUMP', 'FILES'], 'share root shows only structural dirs');
    assert.ok(first.relocated.some(r => r.includes('root-note.txt')), 'root file relocated');
    assert.ok(first.relocated.some(r => r.includes('Archive')), 'root folder relocated');

    // 11. Relocation is a move, not a copy: inode identity is preserved.
    assert.equal(fs.statSync(path.join(u1Files, 'root-note.txt')).ino, rootFileIno, 'inode preserved');
    assert.ok(!fs.existsSync(path.join(u1, 'root-note.txt')), 'no duplicate at share root');

    // 5. Documented root-file mapping: it becomes a FILES/ entry (folder '').
    const noteRow = db.prepare("SELECT * FROM files WHERE stored_name='root-note.txt'").get();
    assert.equal(noteRow.folder, '', 'share-root file maps to FILES root');
    assert.equal(noteRow.user_id, 1);
    assert.equal(ownership.relPathForRow(noteRow), 'u1/FILES/root-note.txt');

    // 2/4. FILES hierarchy matches the logical folder model and is visible.
    const view = webView(db, 1);
    assert.deepEqual(view.folders.sort(), ['Archive', 'Clients', 'Photos'], 'SMB folders visible at root');
    assert.deepEqual(view.files, ['root-note.txt'], 'only FILES-root files at root');
    assert.deepEqual(webView(db, 1, 'Photos').folders, ['2026']);
    assert.deepEqual(webView(db, 1, 'Photos/2026').files, ['trip.jpg']);
    assert.deepEqual(webView(db, 1, 'Clients/Acme').files, ['report.pdf']);
    assert.deepEqual(webView(db, 1, 'Archive').files, ['old.bin']);
    const trip = db.prepare("SELECT * FROM files WHERE stored_name='trip.jpg'").get();
    assert.equal(trip.folder, 'Photos/2026');
    assert.equal(ownership.relPathForRow(trip), 'u1/FILES/Photos/2026/trip.jpg');
    assert.ok(fs.existsSync(path.join(activeRoot, ownership.relPathForRow(trip))), 'row resolves physically');

    // 3. DUMP is a real hierarchy: the SMB-created directory is a folder row
    // and its files resolve inside it, matching the website tree.
    assert.ok(db.prepare("SELECT 1 FROM folders WHERE path='@dump/nested' AND user_id=1").get(),
      'nested DUMP directory created via SMB is a website folder');
    assert.deepEqual(webView(db, 1, '@dump').folders, ['nested'], 'DUMP tree shows the SMB folder');
    const deep = db.prepare("SELECT * FROM files WHERE stored_name='deep.txt'").get();
    assert.equal(deep.folder, '@dump/nested', 'DUMP files keep their folder hierarchy');
    assert.equal(ownership.relPathForRow(deep), 'u1/DUMP/nested/deep.txt');
    const dumped = db.prepare("SELECT * FROM files WHERE stored_name='dumped.png'").get();
    assert.equal(dumped.folder, '@dump');
    assert.equal(webView(db, 1).files.includes('dumped.png'), false, 'DUMP files never appear at FILES root');

    // 6. No internal namespace leaks anywhere.
    noInternalRows(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM folders WHERE path LIKE 'FILES/%'").get().c, 0,
      'logical folders never carry the physical FILES/ prefix');

    // 7. Rename/move preserves every descendant row.
    fs.renameSync(path.join(u1Files, 'Photos'), path.join(u1Files, 'Pictures'));
    const second = await reconciler.scan();
    assert.deepEqual(second.errors, []);
    const movedTrip = db.prepare("SELECT * FROM files WHERE stored_name='trip.jpg'").get();
    assert.equal(movedTrip.folder, 'Pictures/2026', 'descendant folder follows the rename');
    assert.equal(ownership.relPathForRow(movedTrip), 'u1/FILES/Pictures/2026/trip.jpg');
    assert.ok(fs.existsSync(path.join(u1Files, 'Pictures', '2026', 'trip.jpg')));
    assert.deepEqual(webView(db, 1).folders.sort(), ['Archive', 'Clients', 'Pictures']);

    // 10. Cross-user isolation: u2 data is never adopted or relocated by u1.
    write(path.join(activeRoot, 'u2', 'FILES', 'private', 'u2.bin'));
    write(path.join(activeRoot, 'u2', 'u2-root.txt'));
    const third = await reconciler.scan();
    const u2Root = db.prepare("SELECT * FROM files WHERE stored_name='u2-root.txt'").get();
    assert.equal(u2Root.user_id, 2, 'u2 root file belongs to u2');
    assert.equal(u2Root.folder, '');
    assert.ok(fs.existsSync(path.join(activeRoot, 'u2', 'FILES', 'u2-root.txt')));
    assert.ok(!fs.existsSync(path.join(u1Files, 'u2-root.txt')), 'u1 gained nothing from u2');
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM files WHERE user_id=1 AND stored_name='u2.bin'").get().c, 0);

    // 15. No migration needed: a settled tree scans to a no-op.
    const settled = await reconciler.scan();
    assert.deepEqual(settled.registered, [], 'already-migrated data needs no re-import');
    assert.deepEqual(settled.relocated, [], 'nothing left to relocate');
    assert.deepEqual(settled.errors, []);

    // 8 (storage half). A delete through the filesystem drops metadata only
    // after the reconciler's confirmation scans; the vfs_recycle -> Trash leg
    // is covered by scripts/test-smb-recycle-cycle.sh.
    fs.rmSync(path.join(u1Files, 'root-note.txt'));
    await reconciler.scan();
    const gone = await reconciler.scan();
    assert.ok(gone.removed.some(r => r.includes('root-note.txt')), 'deleted file metadata removed');
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM files WHERE stored_name='root-note.txt'").get().c, 0);
    assert.deepEqual(webView(db, 1).files, [], 'web view reflects the SMB delete');

    // 12/13/14 (Samba half) — a trailing [global] include block is idempotent
    // and never rewrites unrelated share sections.
    const movies = '[Movies]\n\tpath = /srv/movies\n\tguest ok = yes\n';
    const main = `[global]\n\tserver string = Debian\n\n${movies}`;
    const once = placeGlobalInclude(main, '/etc/samba/smb.conf.d/dumpbox.conf');
    const twice = placeGlobalInclude(once, '/etc/samba/smb.conf.d/dumpbox.conf');
    assert.equal(once, twice, 'include placement is idempotent');
    assert.equal(once.match(/^\[global\]$/gm).length, 2, 'exactly one appended [global] block');
    assert.ok(once.includes(movies), 'unrelated share section byte-identical');
    assert.ok(!/\[Movies\][^[]*^[[:space:]]*include[[:space:]]*=/m.test(once), 'no include inside [Movies]');

    console.log('SMB storage contract tests passed: share-root structural dirs, FILES hierarchy, nested DUMP,');
    console.log('SMB-created folders visible in the web view, documented root-file mapping, no @smb leakage,');
    console.log('rename cascade, cross-user isolation, inode-preserving relocation, delete metadata,');
    console.log('no-migration settling, idempotent global include, Movies isolation.');
  } finally {
    db.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
