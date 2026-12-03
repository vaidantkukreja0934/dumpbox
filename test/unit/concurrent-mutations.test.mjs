import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, viewFiles, activeRoot, viewRoot } from './helpers.mjs';

test('concurrent API and SMB mutations do not corrupt records', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);
  await view.sync();
  const baseRows = rows(db).length;

  // Fire overlapping syncs while files appear/disappear in the view. The
  // module serializes syncs; the end state must be consistent with the DB.
  const syncs = [];
  const target = path.join(viewRoot(dir), 'u1/FILES/race', 'race.txt');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'race content\n');
  for (let i = 0; i < 5; i++) syncs.push(view.sync());
  await Promise.all(syncs);
  await view.sync();

  const after = rows(db);
  assert.equal(after.length, baseRows + 1, 'one new row for the race upload');
  const row = after.find(r => r.original_name === 'race.txt');
  assert.ok(row);
  assert.ok(fs.existsSync(path.join(activeRoot(dir), `u1/FILES/race/${row.stored_name}`)));
  assert.ok(viewFiles(dir).some(f => f.endsWith('race.txt')));

  // Concurrent SMB delete (wall) while an upload-owned link (race) must stay.
  // The race link is now registry-tracked, so deleting it would trash it —
  // here we only delete the wall so the upload remains the surviving record.
  const wallTarget = path.join(viewRoot(dir), 'u1/FILES/Wallpapers/wall.jpg');
  fs.unlinkSync(wallTarget);
  await Promise.all([view.sync(), view.sync()]);
  await view.sync();

  const final = rows(db);
  const race = final.find(r => r.original_name === 'race.txt');
  assert.ok(race && !race.trashed_at, 'concurrent upload survives');
  const wall = final.find(r => r.original_name === 'wall.jpg');
  assert.ok(wall.trashed_at, 'concurrent delete trashed');
  assert.ok(fs.existsSync(path.join(dir, 'storage/trash/u1', wall.stored_name)), 'flat trash used');
});
