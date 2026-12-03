import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshLab, openDb, createView, rows, activeRoot, viewRoot } from './helpers.mjs';

test('bulk-delete protection refuses a wholesale view wipe', async () => {
  const dir = freshLab();
  const db = openDb(dir);
  const view = await createView(db, dir);
  await view.sync();

  // Create 12 small SMB uploads so we have >10 canonical links to remove.
  const created = [];
  for (let i = 0; i < 12; i++) {
    const name = `bulk-${i}.txt`;
    const target = path.join(viewRoot(dir), `u1/FILES/bulk/${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `bulk ${i}\n`);
    created.push(name);
  }
  await view.sync();
  assert.equal(rows(db).filter(r => r.original_name.startsWith('bulk-')).length, 12);

  // SMB client deletes 11 of them.
  for (const name of created.slice(0, 11)) {
    fs.unlinkSync(path.join(viewRoot(dir), `u1/FILES/bulk/${name}`));
  }

  const result = await view.sync();
  const refused = result.summary.errors.some(e => /Refusing bulk deletion/.test(e));
  assert.ok(refused, 'bulk guard must refuse');

  const after = rows(db);
  const trashedBulk = after.filter(r => r.original_name.startsWith('bulk-') && r.trashed_at);
  assert.equal(trashedBulk.length, 0, 'no rows trashed by a refused bulk delete');
  // All 12 rows remain active and are re-linked afterwards.
  assert.equal(after.filter(r => r.original_name.startsWith('bulk-') && !r.trashed_at).length, 12);
  for (const name of created) {
    assert.ok(fs.existsSync(path.join(viewRoot(dir), `u1/FILES/bulk/${name}`)), `relinked: ${name}`);
  }
  // Bulk rows are all physically present and unwounded.
  for (const row of after.filter(r => r.original_name.startsWith('bulk-'))) {
    assert.ok(fs.existsSync(path.join(activeRoot(dir), `u1/FILES/bulk/${row.stored_name}`)));
  }
});
