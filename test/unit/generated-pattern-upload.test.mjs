import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, viewFiles, activeRoot, viewRoot } from './helpers.mjs';

test('legitimate SMB upload matching the generated-name pattern survives', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);
  await view.sync();

  const before = rows(db).length;
  const name = '1796144636790-jqeqpqb1er-841f19540e.pdf'; // exact generated pattern
  const target = path.join(viewRoot(dir), 'u1/FILES/uploads', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'legit user content that looks generated\n');

  const result = await view.sync();
  assert.equal(result.ok, true, JSON.stringify(result.summary.errors));
  const after = rows(db);

  assert.equal(after.length, before + 1, 'must be adopted as a new row');
  const row = after.find(r => r.original_name === name);
  assert.ok(row, 'row recorded with the original name');
  const phys = path.join(activeRoot(dir), `u1/FILES/uploads/${row.stored_name}`);
  assert.ok(fs.existsSync(phys), 'physical file exists (adopted)');
  assert.ok(fs.existsSync(target), 'view entry survives');
  // Same inode for view link and physical file.
  assert.equal(fs.statSync(target).ino, fs.statSync(phys).ino);
  assert.equal(fs.readFileSync(phys, 'utf8'), 'legit user content that looks generated\n');
});
