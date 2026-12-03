import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, trashRoot, rowByOriginal } from './helpers.mjs';

test('restore and retention cleanup work for SMB-deleted files', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);
  await view.sync();

  // SMB delete wallpaper.
  fs.unlinkSync(path.join(dir, 'view/u1/FILES/Wallpapers/wall.jpg'));
  await view.sync();
  const trashed = rowByOriginal(db, 'wall.jpg');
  assert.ok(trashed.trashed_at);

  // Restore path resolution (web restore uses managed-file-store).
  const { createManagedFileStore } = await import('/opt/dumpbox/backend/core/managed-file-store.js');
  const store = createManagedFileStore({ activeRoot: path.join(dir, 'storage/active'), trashRoot: trashRoot(dir) });
  const trashPath = store.ownerPath(trashed, 'trash');
  assert.ok(fs.existsSync(trashPath), 'restore source resolves');
  const activePath = store.ownerPath(trashed, 'active');
  assert.ok(!fs.existsSync(activePath));

  // Retention cleanup: emulate the background job with retentionDays=0.
  const { createFileLifecycle } = await import('/opt/dumpbox/backend/core/file-lifecycle.js');
  const lifecycle = createFileLifecycle({
    db,
    managedFiles: store,
    activeRoot: path.join(dir, 'storage/active'),
    trashRoot: trashRoot(dir)
  });
  const purged = lifecycle.deleteExpiredTrash({
    retentionDays: 1,
    now: Date.now() + 1000 * 60 * 60 * 24 * 365,
    batchSize: 100
  });
  assert.equal(purged.count, 1, 'expired trashed file purged');
  const after = rows(db);
  assert.ok(!after.some(r => r.id === trashed.id), 'row removed');
  assert.ok(!fs.existsSync(trashPath), 'trash physical removed');
});
