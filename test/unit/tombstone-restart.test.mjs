import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, viewRoot, activeRoot, trashRoot, rowByOriginal, rows, viewFiles } from './helpers.mjs';

function phys(active, row) {
  const folderSeg = row.folder === '@dump' ? 'DUMP'
    : row.folder === '' ? 'FILES' : `FILES/${row.folder}`;
  return path.join(active, `u${row.user_id}`, folderSeg, row.stored_name);
}

test('permanent-delete ghost with tombstone is never adopted after restart', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const makeView = () => createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now() });

  const row = rowByOriginal(db, 'probe.txt');
  const physical = phys(activeRoot(dir), row);
  const stat = fs.statSync(physical);
  const viewLink = path.join(viewRoot(dir), `u${row.user_id}/FILES/Pdfs/Bio Pdfs/probe.txt`);
  assert.ok(fs.existsSync(viewLink), 'fixture view link exists');
  assert.equal(fs.statSync(viewLink).ino, stat.ino, 'view link shares inode');

  // Simulate a permanent delete that happened while the server was down:
  // row gone, physical gone, but the view hardlink survived.
  db.prepare('DELETE FROM files WHERE id=?').run(row.id);
  fs.unlinkSync(physical);

  // The lifecycle would have recorded this tombstone at deletion time.
  const view = makeView();
  view.notePermanentDeletes([{ userId: row.user_id, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs }]);

  const result = await view.sync();
  assert.ok(result.ok, JSON.stringify(result.summary.errors));
  assert.ok(!viewFiles(dir).some(f => f.includes('probe.txt')), 'ghost link removed');
  assert.equal(rowByOriginal(db, 'probe.txt'), undefined, 'no resurrected row');
  assert.ok(!fs.existsSync(physical), 'no physical resurrected');
});

test('inode reuse with different bytes is adopted, not discarded', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const view = createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now() });

  // Place a brand-new file in the view (unmapped), and a tombstone for the
  // SAME inode but DIFFERENT bytes (simulates inode reuse by a new upload).
  const link = path.join(viewRoot(dir), 'u1/FILES/reused.bin');
  fs.writeFileSync(link, 'brand new payload\n');
  const st = fs.statSync(link);
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`INSERT INTO smb_view_tombstones(user_id,dev,ino,size,mtime_ms,created_at,expires_at)
    VALUES(1,?,?,?,?,?,?)`).run(st.dev, st.ino, st.size + 999, st.mtimeMs - 5000, nowIso, futureIso);

  const result = await view.sync();
  assert.ok(result.ok, JSON.stringify(result.summary.errors));
  const adopted = rowByOriginal(db, 'reused.bin');
  assert.ok(adopted, 'file adopted despite same-inode tombstone');
  assert.equal(adopted.size, st.size);
});

test('expired tombstones are purged and no longer block adoption', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const view = createSmbView({ db, activeRoot: activeRoot(dir), trashRoot: trashRoot(dir), viewRoot: viewRoot(dir), audit: null, now: () => Date.now() });

  const link = path.join(viewRoot(dir), 'u1/FILES/expired.bin');
  fs.writeFileSync(link, 'expired ghost payload\n');
  const st = fs.statSync(link);
  const pastIso = new Date(Date.now() - 1000).toISOString();
  db.prepare(`INSERT INTO smb_view_tombstones(user_id,dev,ino,size,mtime_ms,created_at,expires_at)
    VALUES(1,?,?,?,?,?,?)`).run(st.dev, st.ino, st.size, st.mtimeMs, pastIso, pastIso);

  const result = await view.sync();
  assert.ok(result.ok, JSON.stringify(result.summary.errors));
  const left = db.prepare('SELECT COUNT(*) AS n FROM smb_view_tombstones').get().n;
  assert.equal(left, 0, 'expired tombstone purged');
  const adopted = rowByOriginal(db, 'expired.bin');
  assert.ok(adopted, 'expired tombstone no longer blocks adoption (documented window)');
});
