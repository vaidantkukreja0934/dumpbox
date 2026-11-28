'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Regression tests for SMB <-> website filesystem synchronisation.
 *
 * Uses disposable SQLite + filesystem fixtures only. "SMB" operations are
 * plain filesystem calls: that is exactly what Samba performs on the share.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler } = require('../backend/core/storage-reconciler');
const { ensurePhysicalFolderTree, relPathForRow } = require('../backend/core/storage-ownership');
const { createFolder } = require('../backend/core/folder-service');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-sync-'));
const activeRoot = path.join(root, 'active');
const u1 = path.join(activeRoot, 'u1');
const u1Files = path.join(u1, 'FILES');
const u1Dump = path.join(u1, 'DUMP');
const u2 = path.join(activeRoot, 'u2');
const u2Files = path.join(u2, 'FILES');
for (const dir of [u1Files, u1Dump, u2Files]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const PAST = () => new Date(clock - 10000);
let clock = Date.now();
const advance = (ms = 4000) => { clock += ms; };
const write = (file, body = 'payload') => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, body);
  fs.utimesSync(file, PAST(), PAST());
};
const db = new Database(path.join(root, 'sync.db'));
configureConnection(db);
runMigrations(db);
db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)').run('sync-admin', 'x', 'ADMIN', 1e9);
db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)').run('sync-user', 'x', 'USER', 1e9);

const notifications = [];
const audit = { record: () => {} };
const reconciler = new StorageReconciler({
  db, audit, activeRoot, intervalMs: 60000, now: () => clock,
  onChange: ids => notifications.push(ids)
});
// Make refreshForUser() resolve to this instance without leaving a timer behind.
reconciler.start();
reconciler.stop();

const folderRow = (user, p) => db.prepare('SELECT * FROM folders WHERE user_id=? AND path=?').get(user, p);
const fileRow = name => db.prepare('SELECT * FROM files WHERE stored_name=?').get(name);
const refresh = async user => { advance(); return reconciler.scanIfChanged(user); };

async function main() {
  try {
    await reconciler.scan();

    // --- External SMB folder creation + upload become visible ---------------
    write(path.join(u1Files, 'iPadFolder', 'photo.jpg'));
    assert.equal(await refresh(1), true, 'directory fingerprint change triggers a rescan');
    assert.ok(folderRow(1, 'iPadFolder'), 'SMB-created folder registered');
    assert.equal(fileRow('photo.jpg').folder, 'iPadFolder', 'uploaded file mapped to the folder');
    assert.equal(relPathForRow(fileRow('photo.jpg')), 'u1/FILES/iPadFolder/photo.jpg');
    assert.ok(notifications.some(ids => ids.includes(1)), 'open website tabs are notified');

    write(path.join(u1Files, 'iPadFolder', 'second.png'));
    await refresh(1);
    assert.equal(fileRow('second.png').folder, 'iPadFolder', 'second SMB upload registered');
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM files WHERE stored_name='second.png'").get().c, 1,
      'no duplicate file rows');

    // --- SMB rename + nested move cascade ----------------------------------
    fs.renameSync(path.join(u1Files, 'iPadFolder'), path.join(u1Files, 'RenamedFolder'));
    await refresh(1);
    assert.equal(folderRow(1, 'iPadFolder'), undefined, 'old folder row gone');
    assert.ok(folderRow(1, 'RenamedFolder'), 'renamed folder row present');
    assert.equal(folderRow(1, 'RenamedFolder').name, 'RenamedFolder', 'folder display name updated');
    assert.equal(fileRow('photo.jpg').folder, 'RenamedFolder', 'descendant file folder updated');

    fs.mkdirSync(path.join(u1Files, 'RenamedFolder', 'nested'), { mode: 0o700 });
    fs.renameSync(path.join(u1Files, 'RenamedFolder', 'photo.jpg'),
      path.join(u1Files, 'RenamedFolder', 'nested', 'photo.jpg'));
    await refresh(1);
    assert.equal(fileRow('photo.jpg').folder, 'RenamedFolder/nested', 'nested move registered');
    assert.ok(folderRow(1, 'RenamedFolder/nested'), 'nested folder row registered');

    // --- SMB delete: two stable absences, never immediate ------------------
    write(path.join(u1Files, 'RenamedFolder', 'nested', 'todelete.txt'));
    await refresh(1);
    assert.ok(fileRow('todelete.txt'), 'file registered before delete');
    fs.unlinkSync(path.join(u1Files, 'RenamedFolder', 'nested', 'todelete.txt'));
    await reconciler.scan();
    assert.ok(fileRow('todelete.txt'), 'first absence does not delete metadata');
    await reconciler.scan();
    assert.equal(fileRow('todelete.txt'), undefined, 'second absence removes metadata');

    // --- On-demand refresh removes deleted entries too ---------------------
    // The fingerprint gate must not suppress the second scan needed by the
    // stable-absence rule (live symptom: deleted iPad folder stayed visible).
    write(path.join(u1Files, 'refresh-delete.txt'));
    await refresh(1);
    assert.ok(fileRow('refresh-delete.txt'), 'file registered before on-demand delete');
    fs.unlinkSync(path.join(u1Files, 'refresh-delete.txt'));
    await refresh(1);
    assert.ok(fileRow('refresh-delete.txt'), 'first refresh records only an absence');
    await refresh(1);
    assert.equal(fileRow('refresh-delete.txt'), undefined, 'follow-up refresh commits the deletion');

    // --- Website-created folder is mirrored physically ---------------------
    const created = createFolder({
      db, userId: 1, rawName: 'WebFolder', rawParent: '', cleanFolderPath: p => String(p || '').replace(/^\/+|\/+$/g, ''),
      dumpFolder: '@dump', audit, req: null
    });
    ensurePhysicalFolderTree(activeRoot, 1, created.path);
    assert.ok(fs.statSync(path.join(u1Files, 'WebFolder')).isDirectory(), 'website folder exists on the SMB tree');
    await reconciler.scan();
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM folders WHERE user_id=1 AND path='WebFolder'").get().c, 1,
      'no duplicate folder row after website + reconciler');
    write(path.join(u1Files, 'WebFolder', 'web.txt'));
    await refresh(1);
    assert.equal(fileRow('web.txt').folder, 'WebFolder', 'SMB sees the website folder contents');

    // Website rename/move is reflected through the share.
    db.prepare("UPDATE folders SET path='MovedWeb', name='MovedWeb' WHERE user_id=1 AND path='WebFolder'").run();
    db.prepare("UPDATE files SET folder='MovedWeb' WHERE user_id=1 AND folder='WebFolder'").run();
    fs.renameSync(path.join(u1Files, 'WebFolder'), path.join(u1Files, 'MovedWeb'));
    await reconciler.scan();
    assert.ok(fs.existsSync(path.join(u1Files, 'MovedWeb', 'web.txt')), 'renamed tree visible via SMB path');
    assert.equal(fileRow('web.txt').folder, 'MovedWeb');

    // Website-created DUMP folders are mirrored at the same physical path.
    const webDump = createFolder({
      db, userId: 1, rawName: 'WebDump', rawParent: '@dump', cleanFolderPath: p => String(p || '').replace(/^\/+|\/+$/g, ''),
      dumpFolder: '@dump', audit, req: null
    });
    ensurePhysicalFolderTree(activeRoot, 1, webDump.path);
    assert.ok(fs.statSync(path.join(u1Dump, 'WebDump')).isDirectory(), 'website DUMP folder exists on the SMB tree');
    await reconciler.scan();
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM folders WHERE user_id=1 AND path='@dump/WebDump'").get().c, 1,
      'no duplicate folder row for website-created DUMP folder');

    // --- DUMP: nested hierarchy preserved across clients -------------------
    write(path.join(u1Dump, 'SMBDrop', 'dropped.pdf'));
    await refresh(1);
    assert.ok(folderRow(1, '@dump/SMBDrop'), 'DUMP subfolder created by SMB is visible');
    assert.equal(fileRow('dropped.pdf').folder, '@dump/SMBDrop', 'DUMP file keeps its folder');
    assert.equal(relPathForRow(fileRow('dropped.pdf')), 'u1/DUMP/SMBDrop/dropped.pdf');
    assert.ok(fs.existsSync(path.join(activeRoot, relPathForRow(fileRow('dropped.pdf')))));

    write(path.join(u1Dump, 'SMBDrop', 'Inner', 'nested.txt'));
    await refresh(1);
    assert.ok(folderRow(1, '@dump/SMBDrop/Inner'), 'deeper DUMP folder registered');
    assert.equal(fileRow('nested.txt').folder, '@dump/SMBDrop/Inner');
    assert.equal(relPathForRow(fileRow('nested.txt')), 'u1/DUMP/SMBDrop/Inner/nested.txt');

    fs.renameSync(path.join(u1Dump, 'SMBDrop', 'Inner'), path.join(u1Dump, 'SMBDrop', 'Renamed'));
    await refresh(1);
    assert.equal(folderRow(1, '@dump/SMBDrop/Inner'), undefined, 'renamed DUMP folder row updated');
    assert.ok(folderRow(1, '@dump/SMBDrop/Renamed'));
    assert.equal(fileRow('nested.txt').folder, '@dump/SMBDrop/Renamed');
    assert.equal(relPathForRow(fileRow('nested.txt')), 'u1/DUMP/SMBDrop/Renamed/nested.txt');

    fs.mkdirSync(path.join(u1Dump, 'Target'), { mode: 0o700 });
    fs.renameSync(path.join(u1Dump, 'SMBDrop', 'Renamed', 'nested.txt'), path.join(u1Dump, 'Target', 'nested.txt'));
    await refresh(1);
    assert.equal(fileRow('nested.txt').folder, '@dump/Target', 'DUMP move updates folder metadata');
    assert.equal(relPathForRow(fileRow('nested.txt')), 'u1/DUMP/Target/nested.txt');

    fs.unlinkSync(path.join(u1Dump, 'Target', 'nested.txt'));
    await refresh(1);
    assert.ok(fileRow('nested.txt'), 'first absence does not delete nested DUMP file');
    await refresh(1);
    assert.equal(fileRow('nested.txt'), undefined, 'stable absence removes nested DUMP file');

    // --- Multiple users stay isolated --------------------------------------
    write(path.join(u2Files, 'Private', 'secret.txt'));
    await refresh(2);
    assert.ok(folderRow(2, 'Private'), 'user 2 folder registered');
    assert.equal(fileRow('secret.txt').user_id, 2);
    assert.equal(folderRow(1, 'Private'), undefined, 'user 1 cannot see user 2 folder');
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM files WHERE stored_name='secret.txt'").get().c, 1,
      'no cross-user duplicate');

    // --- Idempotence + no internal namespace leakage -----------------------
    const before = db.prepare('SELECT COUNT(*) AS c FROM files').get().c;
    const again = await reconciler.scan();
    assert.deepEqual(again.errors, [], 'repeat scan has no errors');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM files').get().c, before, 'repeat scan creates no duplicates');
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM folders WHERE path='@smb' OR path LIKE '@smb/%'").get().c, 0);

    console.log('SMB/website sync tests passed: external folder/file creation, upload, rename, nested move,');
    console.log('stable delete, website-to-SMB mirroring, multi-user isolation, nested DUMP hierarchy, idempotence.');
  } finally {
    reconciler.stop();
    db.close();
    for (const seg of ['u1', 'u2']) {
      try { fs.chmodSync(path.join(activeRoot, seg), 0o700); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
