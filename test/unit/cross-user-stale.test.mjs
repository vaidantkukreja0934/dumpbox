import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, viewFiles, activeRoot, viewRoot, rowByOriginal } from './helpers.mjs';

test('stale cross-user hardlinks are removed and never expose another user', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);
  await view.sync();

  const bFile = rowByOriginal(db, 'b-file.txt'); // owned by seconduser (u2)
  assert.ok(bFile);
  const bTotalBefore = rows(db).filter(r => r.user_id === 2).length;

  // Host-level tampering: a hardlink to B's physical file appears in A's view.
  const aTarget = path.join(viewRoot(dir), 'u1/FILES/Docs/b-file.txt');
  fs.mkdirSync(path.dirname(aTarget), { recursive: true });
  fs.linkSync(path.join(activeRoot(dir), `u2/FILES/Docs/${bFile.stored_name}`), aTarget);

  const result = await view.sync();
  assert.equal(result.ok, true, JSON.stringify(result.summary.errors));

  assert.ok(!viewFiles(dir).some(f => f.endsWith('u1/FILES/Docs/b-file.txt')), 'foreign projection link removed');
  const bTotalAfter = rows(db).filter(r => r.user_id === 2).length;
  assert.equal(bTotalAfter, bTotalBefore, 'B records untouched');
  assert.ok(fs.existsSync(path.join(activeRoot(dir), `u2/FILES/Docs/${bFile.stored_name}`)), 'B physical data intact');
});
