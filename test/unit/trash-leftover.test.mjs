import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, viewFiles, activeRoot, trashRoot, rowByOriginal } from './helpers.mjs';

test('web-UI trash does not resurrect a file through the view', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);

  await view.sync(); // initial projection
  const before = rows(db);
  const probe = rowByOriginal(db, 'probe.txt');
  assert.ok(probe, 'fixture must contain probe.txt');

  // Mimic the API trash path exactly (file-lifecycle.trashOne):
  // move physical to the FLAT trash layout and mark the row trashed.
  const activePhys = path.join(activeRoot(dir), `u1/FILES/Pdfs/Bio Pdfs/${probe.stored_name}`);
  const trashPhys = path.join(trashRoot(dir), `u1/${probe.stored_name}`);
  fs.mkdirSync(path.dirname(trashPhys), { recursive: true });
  fs.renameSync(activePhys, trashPhys);
  const trashedAt = new Date().toISOString();
  db.prepare('UPDATE files SET trashed_at=? WHERE id=?').run(trashedAt, probe.id);

  const result = await view.sync();
  assert.equal(result.ok, true, JSON.stringify(result.summary.errors));
  const after = rows(db);

  // No resurrection: still exactly the same rows, probe trashed, no new row.
  assert.equal(after.length, before.length, 'row count must not grow');
  const probe2 = after.find(r => r.id === probe.id);
  assert.equal(probe2.trashed_at, trashedAt);
  assert.equal(after.filter(r => r.original_name === 'probe.txt').length, 1);
  // View link is gone, physical file is flat in trash.
  assert.ok(!viewFiles(dir).some(f => f.endsWith('probe.txt')), 'view entry must be removed');
  assert.ok(fs.existsSync(trashPhys), 'trashed physical file must exist flat');
  assert.ok(!fs.existsSync(activePhys), 'active physical file must be gone');
});
