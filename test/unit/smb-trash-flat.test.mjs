import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, viewFiles, activeRoot, trashRoot, viewRoot, rowByOriginal } from './helpers.mjs';

test('SMB deletion trashes to the same flat layout as the web UI', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);
  await view.sync();

  const wall = rowByOriginal(db, 'wall.jpg');
  assert.ok(wall);
  const viewEntry = path.join(viewRoot(dir), `u1/FILES/Wallpapers/wall.jpg`);
  assert.ok(fs.existsSync(viewEntry));

  // SMB delete = client removes the view link.
  fs.unlinkSync(viewEntry);

  const result = await view.sync();
  assert.equal(result.ok, true, JSON.stringify(result.summary.errors));
  const after = rows(db);

  const row = after.find(r => r.id === wall.id);
  assert.ok(row.trashed_at, 'row marked trashed');
  // Flat trash path: <trashRoot>/u1/<stored_name> (matches
  // storage-ownership.relPathForRow(row, 'trash')).
  const flatTrash = path.join(trashRoot(dir), `u1/${wall.stored_name}`);
  assert.ok(fs.existsSync(flatTrash), `flat trash file exists: ${flatTrash}`);
  assert.ok(!fs.existsSync(path.join(activeRoot(dir), `u1/FILES/Wallpapers/${wall.stored_name}`)), 'active file moved away');
  assert.ok(!viewFiles(dir).some(f => f.endsWith('wall.jpg')), 'view entry gone');

  // The web UI must be able to resolve the same path.
  const { createManagedFileStore } = await import('/opt/dumpbox/backend/core/managed-file-store.js');
  const store = createManagedFileStore({ activeRoot: activeRoot(dir), trashRoot: trashRoot(dir) });
  const fullRow = rowByOriginal(db, 'wall.jpg');
  assert.equal(store.ownerPath(fullRow, 'trash'), flatTrash);
  assert.ok(fs.statSync(store.ownerPath(fullRow, 'trash')).isFile());
});
