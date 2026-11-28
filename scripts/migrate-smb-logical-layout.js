'use strict';

/**
 * Production migration for the SMB logical layout (m27016).
 *
 * Physical moves only: rows already carry the logical folder column, so the
 * database needs no update. Before this migration, subtree rows resolve to
 * u<id>/<stored_name>; after it, they resolve to u<id>/DUMP/... or
 * u<id>/FILES/<folder>/... (see storage-ownership.js logicalToSubtreeRel).
 *
 * Usage:
 *   node scripts/migrate-smb-logical-layout.js           # dry-run (default)
 *   node scripts/migrate-smb-logical-layout.js --apply   # perform moves
 *
 * Safety: never overwrites; never follows symlinks; journals every move;
 * skips anything ambiguous (reported, not touched).
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const { getHostPort } = require('../backend/core/host-adapter');
const storagePaths = getHostPort().paths;
const DB_PATH = path.join(storagePaths.data, 'dumpbox.db');
const ACTIVE = path.join(storagePaths.storage, 'active');

const Database = require('better-sqlite3');

const ownership = require('../backend/core/storage-ownership');
const { SMB_TOP_DUMP, SMB_TOP_FILES } = ownership;

const APPLY = process.argv.includes('--apply');
const JOURNAL_PATH = path.join(storagePaths.data, 'smb-logical-migration-journal.json');

function sha256File(file) {
  const crypto = require('node:crypto');
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function safeLstat(p) {
  try {
    const info = fs.lstatSync(p);
    return { missing: false, info };
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true, info: null };
    return { missing: true, info: null, error };
  }
}

async function main() {
  const db = new Database(DB_PATH, { readonly: true });

  // ---- Files (active subtree rows) -------------------------------------
  const rows = db.prepare(`
    SELECT id, stored_name, folder, user_id, size, storage_root, trashed_at
      FROM files ORDER BY id
  `).all();

  const plan = { moves: [], creates: [], skips: [], errors: [] };
  const userDirs = new Set();

  for (const row of rows) {
    if (row.storage_root !== 'subtree' || row.trashed_at !== null) continue;
    const oldRel = `${ownership.ownerSegment(row.user_id)}/${row.stored_name}`;
    const newRel = ownership.relPathForRow(row, 'active');
    if (oldRel === newRel) continue;

    const userDir = ownership.ownerSegment(row.user_id);
    userDirs.add(userDir);

    const oldAbs = path.join(ACTIVE, oldRel);
    const newAbs = path.join(ACTIVE, newRel);
    const oldStat = safeLstat(oldAbs);

    if (oldStat.missing) {
      plan.skips.push({ type: 'file', id: row.id, reason: 'source missing', oldRel, newRel });
      continue;
    }
    if (oldStat.info.isSymbolicLink() || !oldStat.info.isFile()) {
      plan.skips.push({ type: 'file', id: row.id, reason: 'source not a regular file', oldRel, newRel });
      continue;
    }

    const newStat = safeLstat(newAbs);
    if (!newStat.missing) {
      // Destination exists: OK only if it is the same file (already moved).
      if (oldStat.info.ino === newStat.info.ino) {
        plan.skips.push({ type: 'file', id: row.id, reason: 'same inode', oldRel, newRel });
      } else {
        plan.errors.push({ type: 'file', id: row.id, reason: 'destination exists', oldRel, newRel });
      }
      continue;
    }

    plan.moves.push({ type: 'file', id: row.id, oldRel, newRel, size: row.size });
  }

  // ---- Folder physical directories (best effort) ------------------------
  const folderRows = db.prepare('SELECT id, path, user_id FROM folders ORDER BY id').all();
  for (const row of folderRows) {
    const p = row.path;
    if (!p || p === '@dump' || p.startsWith('@dump/') || p === '@smb' || p.startsWith('@smb/')) continue;
    if (p === SMB_TOP_DUMP || p === SMB_TOP_FILES) continue; // reserved containers
    if (p.split('/')[0] === SMB_TOP_DUMP || p.split('/')[0] === SMB_TOP_FILES) continue;

    const userDir = ownership.ownerSegment(row.user_id);
    userDirs.add(userDir);
    const oldRel = `${userDir}/${p}`;
    const newRel = `${userDir}/${ownership.logicalToSubtreeDir(p)}`;
    if (oldRel === newRel) continue;

    const oldAbs = path.join(ACTIVE, oldRel);
    const newAbs = path.join(ACTIVE, newRel);
    const oldStat = safeLstat(oldAbs);
    if (oldStat.missing) continue;
    if (!oldStat.info.isDirectory() || oldStat.info.isSymbolicLink()) {
      plan.skips.push({ type: 'folder', id: row.id, reason: 'not a safe directory', oldRel, newRel });
      continue;
    }
    const newStat = safeLstat(newAbs);
    if (!newStat.missing) {
      // Merge contents entry-by-entry; never overwrite.
      let children;
      try { children = fs.readdirSync(oldAbs); } catch (error) { plan.errors.push({ type: 'folder', id: row.id, reason: `readdir: ${error.message}` }); continue; }
      for (const child of children) {
        const src = path.join(oldAbs, child);
        const dst = path.join(newAbs, child);
        const dstStat = safeLstat(dst);
        if (!dstStat.missing) { plan.skips.push({ type: 'folder-child', id: row.id, reason: 'destination exists', child }); continue; }
        plan.moves.push({ type: 'folder-child', id: row.id, oldRel: path.relative(ACTIVE, src), newRel: path.relative(ACTIVE, dst) });
      }
      continue;
    }
    plan.moves.push({ type: 'folder', id: row.id, oldRel, newRel });
  }

  // ---- Flat legacy originals (top-level active copies) ------------------
  // Before the m26795 cutover, files lived flat at the active root. The
  // cutover hard-linked them into u<id>/ and the flat copies were preserved
  // for reversibility. After our logical moves they are unreferenced, so we
  // quarantine them (never delete) once byte-identical to the moved copy.
  const flatOriginals = [];
  for (const m of plan.moves.filter(x => x.type === 'file')) {
    const flat = path.join(ACTIVE, m.oldRel.split('/').pop());
    const flatStat = safeLstat(flat);
    if (flatStat.missing) continue;
    if (!flatStat.info.isFile() || flatStat.info.isSymbolicLink()) continue;
    flatOriginals.push({ id: m.id, oldRel: path.relative(ACTIVE, flat) });
  }

  // ---- Report -----------------------------------------------------------
  console.log('SMB logical layout migration plan');
  console.log('  mode            :', APPLY ? 'APPLY' : 'DRY-RUN');
  console.log('  storage root     :', ACTIVE);
  console.log('  file moves       :', plan.moves.filter(m => m.type === 'file').length);
  console.log('  folder moves     :', plan.moves.filter(m => m.type === 'folder').length);
  console.log('  folder-child moves:', plan.moves.filter(m => m.type === 'folder-child').length);
  console.log('  dirs to create   :', new Set(plan.moves.map(m => path.dirname(path.join(ACTIVE, m.newRel)))).size);
  console.log('  flat originals   :', flatOriginals.length, '(quarantined if byte-identical)');
  console.log('  skips            :', plan.skips.length);
  console.log('  errors           :', plan.errors.length);
  if (plan.errors.length) {
    console.log('  -- first errors --');
    for (const e of plan.errors.slice(0, 10)) console.log('   ', JSON.stringify(e));
  }
  if (!plan.moves.length && !flatOriginals.length) {
    console.log('Nothing to move.');
    db.close();
    return;
  }

  if (!APPLY) {
    console.log('Dry-run complete. Re-run with --apply to perform moves.');
    db.close();
    return;
  }

  // ---- Apply -------------------------------------------------------------
  const journal = { appliedAt: new Date().toISOString(), moves: [], skips: [], errors: [] };
  const seenDirs = new Set();
  for (const m of plan.moves) {
    const oldAbs = path.join(ACTIVE, m.oldRel);
    const newAbs = path.join(ACTIVE, m.newRel);
    const parent = path.dirname(newAbs);
    if (!seenDirs.has(parent)) {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const info = fs.lstatSync(parent);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        journal.errors.push({ ...m, reason: 'parent unsafe' });
        continue;
      }
      fs.chmodSync(parent, 0o700);
      seenDirs.add(parent);
    }
    const srcStat = safeLstat(oldAbs);
    if (srcStat.missing) { journal.skips.push({ ...m, reason: 'source vanished' }); continue; }
    const dstStat = safeLstat(newAbs);
    if (!dstStat.missing) { journal.errors.push({ ...m, reason: 'destination appeared' }); continue; }
    try {
      fs.renameSync(oldAbs, newAbs);
      journal.moves.push(m);
    } catch (error) {
      journal.errors.push({ ...m, reason: error.message });
    }
  }

  // Post-apply verification: every moved file still resolves and matches size.
  for (const m of journal.moves.filter(x => x.type === 'file')) {
    const newAbs = path.join(ACTIVE, m.newRel);
    const st = safeLstat(newAbs);
    if (st.missing) { journal.errors.push({ ...m, reason: 'verify: missing after move' }); continue; }
    if (m.size != null && Number(st.info.size) !== Number(m.size)) {
      journal.errors.push({ ...m, reason: `verify: size mismatch ${st.info.size} != ${m.size}` });
    }
  }

  // Quarantine flat legacy originals that are byte-identical to the moved copy.
  const quarantineRoot = path.join(ACTIVE, `.dumpbox-legacy-preserved-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(quarantineRoot, { recursive: true, mode: 0o700 });
  let quarantined = 0;
  for (const flat of flatOriginals) {
    const moved = journal.moves.find(m => m.type === 'file' && m.id === flat.id);
    if (!moved) continue;
    const newAbs = path.join(ACTIVE, moved.newRel);
    const flatAbs = path.join(ACTIVE, flat.oldRel);
    let hashesEqual = false;
    try {
      const [a, b] = await Promise.all([sha256File(flatAbs), sha256File(newAbs)]);
      hashesEqual = a === b;
    } catch (error) {
      journal.errors.push({ ...flat, reason: `hash verify failed: ${error.message}` });
      continue;
    }
    if (!hashesEqual) {
      journal.errors.push({ ...flat, reason: 'flat original differs from moved copy — left in place' });
      continue;
    }
    try {
      fs.renameSync(flatAbs, path.join(quarantineRoot, path.basename(flatAbs)));
      journal.moves.push({ type: 'flat-original', id: flat.id, oldRel: flat.oldRel, newRel: path.relative(ACTIVE, path.join(quarantineRoot, path.basename(flatAbs))) });
      quarantined++;
    } catch (error) {
      journal.errors.push({ ...flat, reason: `quarantine failed: ${error.message}` });
    }
  }
  if (quarantined === 0) fs.rmdirSync(quarantineRoot);

  fs.writeFileSync(JOURNAL_PATH, JSON.stringify(journal, null, 2), { mode: 0o600 });
  console.log('Applied moves:', journal.moves.length, 'skips:', journal.skips.length, 'errors:', journal.errors.length);
  console.log('Quarantined flat originals:', quarantined, '→', quarantineRoot);
  console.log('Journal:', JOURNAL_PATH);
  db.close();
  if (journal.errors.length) {
    console.error('Migration completed with errors — review the journal.');
    process.exit(1);
  }
}

main().catch(error => {
  console.error('Migration failed:', error);
  process.exit(1);
});
