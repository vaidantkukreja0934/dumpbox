import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, viewRoot, activeRoot, trashRoot, rowByOriginal } from './helpers.mjs';

function phys(active, row) {
  const folderSeg = row.folder === '@dump' ? 'DUMP'
    : row.folder === '' ? 'FILES' : `FILES/${row.folder}`;
  return path.join(active, `u${row.user_id}`, folderSeg, row.stored_name);
}

test('SMB cross-folder move relocates physical file and is stable', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const { createManagedFileStore } = await import('/opt/dumpbox/backend/core/managed-file-store.js');
  const managedFiles = createManagedFileStore({ activeRoot: activeRoot(dir), trashRoot: trashRoot(dir) });
  const view = createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now(), managedFiles });

  const row = rowByOriginal(db, 'probe.txt');
  assert.ok(row, 'fixture probe row exists');
  const before = fs.statSync(phys(activeRoot(dir), row));

  // Client moves the file across folders via the view: link is renamed to a
  // new logical path, the old one disappears.
  const src = path.join(viewRoot(dir), `u${row.user_id}/FILES/Pdfs/Bio Pdfs/probe.txt`);
  const destDir = path.join(viewRoot(dir), `u${row.user_id}/FILES/Docs`);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  fs.renameSync(src, path.join(destDir, 'probe.txt'));

  const result = await view.sync();
  assert.ok(result.ok, JSON.stringify(result.summary.errors));

  const moved = rowByOriginal(db, 'probe.txt');
  assert.equal(moved.folder, 'Docs');
  const after = fs.statSync(phys(activeRoot(dir), moved));
  assert.equal(after.ino, before.ino, 'inode identity preserved');
  assert.ok(fs.existsSync(phys(activeRoot(dir), moved)), 'physical file at new folder');
  assert.ok(!fs.existsSync(path.join(activeRoot(dir), `u${row.user_id}/FILES/Pdfs/Bio Pdfs/${row.stored_name}`)), 'old physical path gone');

  // Subsequent sync must not oscillate the folder (reconciler-style check).
  const result2 = await view.sync();
  assert.ok(result2.ok, JSON.stringify(result2.summary.errors));
  assert.equal(rowByOriginal(db, 'probe.txt').folder, 'Docs');
});

test('SMB nested cross-folder move', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const { createManagedFileStore } = await import('/opt/dumpbox/backend/core/managed-file-store.js');
  const managedFiles = createManagedFileStore({ activeRoot: activeRoot(dir), trashRoot: trashRoot(dir) });
  const view = createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now(), managedFiles });

  const row = rowByOriginal(db, 'notes.pdf');
  const src = path.join(viewRoot(dir), `u${row.user_id}/FILES/Pdfs/notes.pdf`);
  const destDir = path.join(viewRoot(dir), `u${row.user_id}/FILES/A/B/C`);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  fs.renameSync(src, path.join(destDir, 'notes.pdf'));

  const result = await view.sync();
  assert.ok(result.ok, JSON.stringify(result.summary.errors));
  const moved = rowByOriginal(db, 'notes.pdf');
  assert.equal(moved.folder, 'A/B/C');
  assert.ok(fs.existsSync(phys(activeRoot(dir), moved)), 'nested physical destination exists');
});

test('SMB same-folder rename only updates the display name', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const { createManagedFileStore } = await import('/opt/dumpbox/backend/core/managed-file-store.js');
  const managedFiles = createManagedFileStore({ activeRoot: activeRoot(dir), trashRoot: trashRoot(dir) });
  const view = createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now(), managedFiles });

  const row = rowByOriginal(db, 'wall.jpg');
  const oldPhys = phys(activeRoot(dir), row);
  const beforeIno = fs.statSync(oldPhys).ino;
  const src = path.join(viewRoot(dir), `u${row.user_id}/FILES/Wallpapers/wall.jpg`);
  fs.renameSync(src, path.join(path.dirname(src), 'wallpaper-renamed.jpg'));

  const result = await view.sync();
  assert.ok(result.ok, JSON.stringify(result.summary.errors));
  const renamed = rowByOriginal(db, 'wallpaper-renamed.jpg');
  assert.equal(renamed.folder, 'Wallpapers');
  assert.equal(phys(activeRoot(dir), renamed), oldPhys, 'physical path untouched by same-folder rename');
  assert.equal(fs.statSync(oldPhys).ino, beforeIno, 'inode untouched');
});

test('SMB move relocation failure keeps DB and filesystem consistent, then recovers', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createManagedFileStore } = await import('/opt/dumpbox/backend/core/managed-file-store.js');
  const realManagedFiles = createManagedFileStore({ activeRoot: activeRoot(dir), trashRoot: trashRoot(dir) });
  const mod = await import('/opt/dumpbox/backend/core/smb-view.js');
  const failingManagedFiles = { relocateOwned() { throw new Error('simulated relocate failure'); } };

  const row = rowByOriginal(db, 'probe.txt');
  const src = path.join(viewRoot(dir), `u${row.user_id}/FILES/Pdfs/Bio Pdfs/probe.txt`);
  const destDir = path.join(viewRoot(dir), `u${row.user_id}/FILES/Docs`);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  fs.renameSync(src, path.join(destDir, 'probe.txt'));

  const failingView = mod.createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now(), managedFiles: failingManagedFiles });
  const failed = await failingView.sync();
  assert.equal(failed.ok, false);
  assert.ok(failed.summary.errors.some(e => /simulated relocate failure/.test(e)), 'error surfaced');
  const unchanged = rowByOriginal(db, 'probe.txt');
  assert.equal(unchanged.folder, 'Pdfs/Bio Pdfs', 'DB folder not changed');
  assert.ok(fs.existsSync(phys(activeRoot(dir), unchanged)), 'physical file still at original folder');

  // Once relocation works again, the next sync completes the move.
  const okView = mod.createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now(), managedFiles: realManagedFiles });
  const ok = await okView.sync();
  assert.ok(ok.ok, JSON.stringify(ok.summary.errors));
  const moved = rowByOriginal(db, 'probe.txt');
  assert.equal(moved.folder, 'Docs');
  assert.ok(fs.existsSync(phys(activeRoot(dir), moved)));
});
