import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, viewFiles, activeRoot, rowByOriginal } from './helpers.mjs';

test('permanent deletion does not resurrect a file through the view', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);

  await view.sync(); // initial projection creates the canonical link
  const before = rows(db);
  const notes = rowByOriginal(db, 'notes.pdf');
  assert.ok(notes);

  // Then the file is permanently deleted: row removed AND physical unlinked
  // (managed-file-store permanentlyDelete). Only the view hardlink remains.
  const activePhys = path.join(activeRoot(dir), `u1/FILES/Pdfs/${notes.stored_name}`);
  const stat = fs.statSync(activePhys);
  db.prepare('DELETE FROM files WHERE id=?').run(notes.id);
  fs.unlinkSync(activePhys);

  // The production lifecycle records a tombstone at permanent-delete time;
  // emulate that so the ghost is not adopted after the restart window.
  view.notePermanentDeletes([{ userId: notes.user_id, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs }]);

  const result = await view.sync();
  assert.equal(result.ok, true, JSON.stringify(result.summary.errors));
  const after = rows(db);

  // Ghost link is removed, NOT adopted back as a new file.
  assert.equal(after.length, before.length - 1, 'no new row may appear');
  assert.ok(!viewFiles(dir).some(f => f.endsWith('notes.pdf')), 'ghost view entry must be removed');
  assert.ok(!after.some(r => r.original_name === 'notes.pdf'));
});
