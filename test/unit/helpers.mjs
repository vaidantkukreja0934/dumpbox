import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

// Each test gets its own copy of the bootstrapped fixture lab; the copy is
// made under the same parent so hardlink/trash tests never touch production.
// cp -a (not fs.cpSync) preserves the fixture's hardlinks, which the view
// tests depend on.
export function freshLab() {
  const base = process.env.SMBVIEW_FIXTURE_DIR;
  if (!base) throw new Error('SMBVIEW_FIXTURE_DIR not set');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'smbview-u-'));
  execFileSync('cp', ['-a', `${base}/.`, dir]);
  return dir;
}

export const dbPath = dir => path.join(dir, 'db', 'dumpbox.db');
export const viewRoot = dir => path.join(dir, 'view');
export const activeRoot = dir => path.join(dir, 'storage', 'active');
export const trashRoot = dir => path.join(dir, 'storage', 'trash');

export function openDb(dir) {
  const db = new Database(dbPath(dir));
  db.pragma('journal_mode = WAL');
  return db;
}

export async function createView(db, dir) {
  const { createSmbView } = await import('/opt/dumpbox/backend/core/smb-view.js');
  return createSmbView({
    db,
    activeRoot: activeRoot(dir),
    trashRoot: trashRoot(dir),
    viewRoot: viewRoot(dir),
    audit: null,
    now: () => Date.now()
  });
}

export function rows(db) {
  return db.prepare('SELECT id, original_name, folder, stored_name, size, trashed_at FROM files ORDER BY id').all();
}

export function rowByOriginal(db, original) {
  return db.prepare('SELECT * FROM files WHERE original_name = ? ORDER BY id LIMIT 1').get(original);
}

export function viewFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(path.join(viewRoot(dir), rel), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk('');
  return out;
}
