'use strict';

/**
 * Optional SMB virtual-name view.
 *
 * DumpBox keeps generated physical names (`stored_name`). Samba cannot expose
 * two different names for one inode, so when the view is enabled the share is
 * rooted at a hardlink tree whose entry names come from `original_name`.
 *
 * The view is strictly a projection: the physical tree and SQLite rows stay
 * authoritative. Changes made through SMB are converted back into DumpBox
 * metadata by this module (upload -> register, rename/move -> metadata update,
 * delete -> trash) and are then projected again. Nothing here changes a
 * password, network setting, or storage identifier.
 */

const fs = require('node:fs');
const path = require('node:path');

const { reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation } = require('./quota');
const { createInodeMap } = require('./inode-map');
const {
  SMB_TOP_DUMP,
  SMB_TOP_FILES,
  isOwnerSegment,
  ownerIdFromSegment,
  ensureUserSubtree,
  ensurePhysicalFolderTree,
  logicalToSubtreeRel,
  logicalToSubtreeDir,
  relPathForRow
} = require('./storage-ownership');
const { cleanFolderPath, uniqueStoredName } = require('./db');

const MARKER = '.dumpbox-smb-view-v1';
const GENERATED = /^\d{13}-[a-z0-9]{10,20}-[a-f0-9]{10}\.[^.]+$/i;
const WATCH_DEBOUNCE_MS = 250;
const MAX_BULK_DELETES = 10; // Refuse a wholesale view wipe: treat it as a mount problem.
// Hardlink tombstones. A permanently deleted file leaves its view hardlink
// behind; after a restart that link is indistinguishable from a fresh SMB
// upload unless we remember (user, dev, ino) for a bounded time. The size and
// mtime of the deleted file are stored so an inode that gets reused by a new
// file (different bytes) is never mistaken for the ghost.
const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INODE_REUSE_SLACK_MS = 2000;

function assertSameDevice(activeRoot, viewRoot) {
  let activeStat;
  let viewStat;
  try { activeStat = fs.statSync(activeRoot); }
  catch (error) { throw new Error(`cannot stat active storage root ${activeRoot}: ${error.message}`); }
  try { viewStat = fs.statSync(viewRoot); }
  catch (error) { throw new Error(`cannot stat SMB view root ${viewRoot}: ${error.message}`); }
  if (activeStat.dev !== viewStat.dev) {
    throw new Error(
      `SMB view root ${viewRoot} is on a different filesystem than storage ${activeRoot} ` +
      `(device ${activeStat.dev} vs ${viewStat.dev}); hardlinks would fail with EXDEV`
    );
  }
}

function ensureTombstoneTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS smb_view_tombstones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    dev INTEGER NOT NULL,
    ino INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE(user_id, dev, ino)
  )`);
}

// Persisted record of which view path we created for which active row. This
// replaces the old memory-only linkedRels set, so an SMB delete is recognised
// even on the very sync after the link was created (including after a
// restart). The row's current canonical rel is kept in sync on adopt,
// rename/move, relink, and trash.
function ensureLinksTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS smb_view_links (
    user_id INTEGER NOT NULL,
    row_id INTEGER NOT NULL,
    rel TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (row_id)
  )`);
}

function safeLogicalName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 200 &&
    name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') &&
    !name.includes('\0') && !/[\x00-\x1f\x7f]/.test(name);
}

function logicalFolderForViewRel(rel) {
  const parts = String(rel).split('/').filter(Boolean);
  const ns = parts.shift();
  if (!ns || (ns !== SMB_TOP_FILES && ns !== SMB_TOP_DUMP)) return null;
  const file = parts.pop();
  if (!safeLogicalName(file)) return null;
  const rest = parts.join('/');
  const raw = ns === SMB_TOP_DUMP ? (rest ? `@dump/${rest}` : '@dump') : rest;
  try { return cleanFolderPath(raw); } catch { return null; }
}

function mimeFor(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  return ({
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
    zip: 'application/zip', mp4: 'video/mp4', mkv: 'video/x-matroska',
    webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg',
    wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg'
  })[ext] || 'application/octet-stream';
}

function walkFiles(root, out = [], rel = '') {
  let dirents;
  try { dirents = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of dirents) {
    if (entry.name.startsWith('.')) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(full, out, childRel);
    else if (entry.isFile()) out.push({ rel: childRel, full });
  }
  return out;
}

function createSmbView({ db, activeRoot, trashRoot, viewRoot, audit = null, now = Date.now, managedFiles = null }) {
  if (!db || !activeRoot || !trashRoot || !viewRoot || !path.isAbsolute(viewRoot)) {
    throw new TypeError('SMB view needs absolute activeRoot, trashRoot and viewRoot');
  }
  assertSameDevice(activeRoot, viewRoot);
  ensureTombstoneTable(db);
  ensureLinksTable(db);
  const inodeMap = createInodeMap(db);
  let chain = Promise.resolve();
  let watcher = null;
  let timer = null;
  let pollTimer = null;
  let syncing = false;
  let lastResult = { ok: false, reason: 'not yet synced' };

  function log(level, message) {
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn(`[DumpBox SMB view] ${message}`);
  }

  function recordAudit(userId, action, targetId) {
    if (!audit || typeof audit.record !== 'function') return;
    try { audit.record(null, { action, targetType: 'file', targetId, result: 'success', actorLabel: 'system:smb-view', userId }); }
    catch { /* auditing must never break storage projection */ }
  }

  function ready() {
    if (!fs.existsSync(viewRoot)) return 'view root missing';
    if (!fs.statSync(viewRoot).isDirectory()) return 'view root is not a directory';
    if (!fs.existsSync(path.join(viewRoot, MARKER))) return 'view marker missing (unmanaged tree; refusing to sync)';
    return null;
  }

  function userDir(userId) { return path.join(viewRoot, `u${userId}`); }

  function deleteViewEntries(entries, summary) {
    for (const entry of entries) {
      try { fs.unlinkSync(entry.full); summary.removedStale += 1; }
      catch (error) { summary.errors.push(`${entry.rel}: ${error.message}`); }
    }
  }

  function noteLink(rowId, userId, rel) {
    try {
      db.prepare(`INSERT INTO smb_view_links(user_id,row_id,rel,created_at)
        VALUES(?,?,?,?)
        ON CONFLICT(row_id) DO UPDATE SET rel=excluded.rel, created_at=excluded.created_at`)
        .run(userId, Number(rowId), rel, new Date(now()).toISOString());
    } catch { /* registry writes must never break projection */ }
  }
  function linkRel(rowId) {
    try { return db.prepare('SELECT rel FROM smb_view_links WHERE row_id=?').get(Number(rowId))?.rel ?? null; }
    catch { return null; }
  }
  function forgetLink(rowId) {
    try { db.prepare('DELETE FROM smb_view_links WHERE row_id=?').run(Number(rowId)); } catch {}
  }
  function forgetRow(rowId) { forgetLink(rowId); }

  function purgeExpiredTombstones() {
    try {
      db.prepare('DELETE FROM smb_view_tombstones WHERE expires_at < ?').run(new Date(now()).toISOString());
    } catch { /* cleanup must never break projection */ }
  }

  function recordTombstones(items) {
    if (!Array.isArray(items) || items.length === 0) return;
    const nowIso = new Date(now()).toISOString();
    const expiresIso = new Date(now() + TOMBSTONE_TTL_MS).toISOString();
    const upsert = db.prepare(`INSERT INTO smb_view_tombstones(user_id,dev,ino,size,mtime_ms,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(user_id,dev,ino) DO UPDATE SET
        size=excluded.size, mtime_ms=excluded.mtime_ms,
        created_at=excluded.created_at, expires_at=excluded.expires_at`);
    const tx = db.transaction(() => {
      for (const item of items) {
        if (!item || !Number.isSafeInteger(item.userId) || !Number.isSafeInteger(item.dev) ||
            !Number.isSafeInteger(item.ino)) continue;
        upsert.run(item.userId, item.dev, item.ino, Number(item.size) || 0, Math.round(Number(item.mtimeMs) || 0), nowIso, expiresIso);
      }
    });
    tx.immediate();
  }

  function tombstoneHit(userId, stat) {
    const hit = db.prepare('SELECT size,mtime_ms,expires_at FROM smb_view_tombstones WHERE user_id=? AND dev=? AND ino=?')
      .get(userId, stat.dev, stat.ino);
    if (!hit) return false;
    if (Date.parse(hit.expires_at) < now()) { purgeExpiredTombstones(); return false; }
    // A matching size and close mtime mean this is the very file we deleted;
    // a mismatch means the inode was reused by a legitimate new file.
    return Number(hit.size) === stat.size && Math.abs(Number(hit.mtime_ms) - stat.mtimeMs) <= INODE_REUSE_SLACK_MS;
  }

  function syncOnce() {
    const summary = { linked: 0, removedStale: 0, imported: 0, renamed: 0, trashed: 0, skipped: 0, errors: [] };
    const reason = ready();
    if (reason) { summary.errors.push(reason); lastResult = { ok: false, reason, summary }; return lastResult; }
    purgeExpiredTombstones();

    const users = new Set();
    for (const row of db.prepare('SELECT DISTINCT user_id FROM files WHERE trashed_at IS NULL').all()) users.add(Number(row.user_id));
    for (const row of db.prepare('SELECT DISTINCT user_id FROM folders').all()) users.add(Number(row.user_id));
    for (const entry of fs.readdirSync(viewRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && isOwnerSegment(entry.name)) users.add(ownerIdFromSegment(entry.name));
    }

    const expected = new Map(); // view rel path -> row
    const byInode = new Map();   // dev:ino -> active row
    const trashByInode = new Map(); // dev:ino -> trashed row (flat trash layout)
    const activeRows = db.prepare(`SELECT id,user_id,original_name,stored_name,size,mime,created_at,folder,storage_root,trashed_at
      FROM files WHERE trashed_at IS NULL`).all();
    const trashRows = db.prepare(`SELECT id,user_id,original_name,stored_name,size,mime,created_at,folder,storage_root,trashed_at
      FROM files WHERE trashed_at IS NOT NULL`).all();
    const physicalFull = row => path.join(activeRoot, relPathForRow({ ...row, trashed_at: null }, 'active'));
    for (const row of activeRows) {
      const physical = physicalFull(row);
      let stat;
      try { stat = fs.statSync(physical); } catch { summary.skipped += 1; continue; }
      byInode.set(`${stat.dev}:${stat.ino}`, { row, physical });
    }
    // Trashed rows live at a flat path: <trashRoot>/u<uid>/<stored_name>.
    // Tracking them lets us tell a leftover view hardlink of a trashed file
    // apart from a genuinely new SMB upload (which must be adopted).
    for (const row of trashRows) {
      let physical;
      try { physical = path.join(trashRoot, relPathForRow(row, 'trash')); }
      catch { summary.skipped += 1; continue; }
      let stat;
      try { stat = fs.statSync(physical); } catch { continue; }
      trashByInode.set(`${stat.dev}:${stat.ino}`, { row, physical });
    }

    for (const userId of users) {
      if (!Number.isSafeInteger(userId) || userId < 1) continue;
      const base = userDir(userId);
      try {
        for (const top of [SMB_TOP_DUMP, SMB_TOP_FILES]) fs.mkdirSync(path.join(base, top), { recursive: true, mode: 0o700 });
      } catch (error) { summary.errors.push(`u${userId}: ${error.message}`); continue; }
    }

    // Compute the canonical view name for every active row, de-duplicating
    // without touching original_name or any physical file.
    for (const row of activeRows.sort((a, b) => a.id - b.id)) {
      if (!safeLogicalName(row.original_name)) { summary.skipped += 1; continue; }
      try {
        const rel = logicalToSubtreeRel(row.folder, row.original_name);
        const uid = Number(row.user_id);
        if (!Number.isSafeInteger(uid) || uid < 1) { summary.skipped += 1; continue; }
        const viewRel = `u${uid}/${rel}`;
        let candidate = viewRel;
        let n = 2;
        while (expected.has(candidate)) {
          const ext = path.extname(row.original_name);
          const stem = ext ? row.original_name.slice(0, -ext.length) : row.original_name;
          const alt = `${stem} (${n++})${ext}`;
          if (!safeLogicalName(alt)) break;
          candidate = `u${uid}/${logicalToSubtreeRel(row.folder, alt)}`;
        }
        expected.set(candidate, { row, physical: physicalFull(row) });
      } catch (error) { summary.errors.push(`file ${row.id}: ${error.message}`); }
    }

    const entries = walkFiles(viewRoot);
    const expectedByFull = new Map([...expected.keys()].map(rel => [path.join(viewRoot, rel), rel]));
    const deletes = [];
    const mappedRowIds = new Set();
    const externalMovedIds = new Set(); // rows moved by API/WebDAV, not SMB

    for (const entry of entries) {
      const segments = entry.rel.split('/');
      const owner = segments.shift();
      if (!isOwnerSegment(owner)) { summary.skipped += 1; continue; }
      const userId = ownerIdFromSegment(owner);
      const logicalRel = segments.join('/');
      const folder = logicalFolderForViewRel(logicalRel);
      if (folder === null) { summary.skipped += 1; continue; }
      const name = path.basename(logicalRel);
      let stat;
      try { stat = fs.statSync(entry.full); } catch (error) { summary.errors.push(`${entry.rel}: ${error.message}`); continue; }
      const key = `${stat.dev}:${stat.ino}`;
      const mapped = byInode.get(key);

      if (expectedByFull.has(entry.full)) {
        // Canonical link exists; make sure the persisted "ours" record matches
        // so a later SMB delete of it is recognised.
        const matched = mapped;
        if (matched) noteLink(Number(matched.row.id), Number(matched.row.user_id), expectedByFull.get(entry.full));
        // Reconcile the recorded size with the physical file. Adoption stats
        // the view entry while an SMB writer may still be flushing through
        // its open handle, so the first recorded size can be a prefix of the
        // final file (observed in production: 1 MiB and 0-byte rows for files
        // that finished at 2.7 MB / 128 KiB). The canonical link is a hardlink
        // to the managed file, so stat.size is authoritative; quota usage is
        // SUM(files.size), so this also corrects accounting.
        const known = matched?.row || expected.get(expectedByFull.get(entry.full))?.row;
        if (known && known.trashed_at == null && Number(known.size) !== stat.size) {
          try {
            db.prepare('UPDATE files SET size=? WHERE id=? AND user_id=? AND trashed_at IS NULL AND size=?')
              .run(stat.size, known.id, known.user_id, known.size);
            summary.resized = (summary.resized || 0) + 1;
          } catch (error) { summary.errors.push(`${entry.rel}: ${error.message}`); }
        }
        continue;
      }

      if (mapped) {
        const { row } = mapped;
        if (Number(row.user_id) !== userId) {
          // A hardlink resolving to another user's row can only exist here via
          // host-level tampering. Removing the projection link never touches
          // the physical data and stops a stale cross-user alias from showing.
          deletes.push(entry);
          continue;
        }
        // Decide whether this entry is a genuine SMB rename/move of the view
        // link we projected, or a stale alias left behind by a DB-side move
        // (WebDAV MOVE, web UI move). smb_view_links records the last view
        // path we created for the row:
        //   - if this entry IS that recorded path, the client did not touch
        //     the view link; the DB row changed underneath us -> stale alias.
        //   - if the recorded path still matches the row's current metadata
        //     and this entry is a *different* path, the client renamed the
        //     view link itself -> genuine SMB rename/move.
        //   - no recorded path: fall back to whether the row's canonical path
        //     exists (external move -> alias, else first projection -> rename).
        const recorded = linkRel(Number(row.id));
        const canonicalRel = `u${userId}/${logicalToSubtreeRel(row.folder, row.original_name)}`;
        const canonicalExists = fs.existsSync(path.join(viewRoot, canonicalRel));
        const dbStillMatchesRecorded = !!recorded && canonicalRel === recorded;
        const isStaleAlias = recorded && entry.rel === recorded
          ? true
          : dbStillMatchesRecorded
            ? false
            : !recorded ? canonicalExists : true;
        if (isStaleAlias) {
          // API/WebDAV-side rename or move: the row already points at its
          // canonical path. Never rewrite DB metadata, never relocate the
          // physical file, never touch the canonical hardlink. Only the stale
          // alias is unlinked; the relink pass projects the current canonical.
          externalMovedIds.add(Number(row.id));
          deletes.push(entry);
          continue;
        }
        // Genuine SMB rename/move: the row's metadata is still what we
        // projected; treat the walked entry as the new canonical location and
        // keep the row out of the missing-canonical delete sweep.
        mappedRowIds.add(Number(row.id));
        const previousFolder = String(row.folder || '');
        const movedToDifferentFolder = folder !== previousFolder;
        try {
          const tx = db.transaction(() => {
            const changed = db.prepare('UPDATE files SET original_name=?, folder=? WHERE id=? AND user_id=? AND trashed_at IS NULL')
              .run(name, folder, row.id, userId);
            if (changed.changes !== 1) throw new Error('file changed during SMB rename');
            if (movedToDifferentFolder) {
              if (!managedFiles) throw new Error('physical relocation unavailable (managedFiles not provided)');
              // Same relocation the web move API uses; the DB row and the
              // physical file move together, so the reconciler never sees a
              // folder mismatch to flip back.
              managedFiles.relocateOwned(
                { user_id: userId, stored_name: row.stored_name, storage_root: row.storage_root || 'subtree', folder: previousFolder },
                { user_id: userId, stored_name: row.stored_name, storage_root: row.storage_root || 'subtree', folder }
              );
            }
            recordAudit(userId, movedToDifferentFolder ? 'file.move' : 'file.rename', row.id);
          });
          tx.immediate();
          noteLink(Number(row.id), userId, entry.rel);
          summary.renamed += 1;
        } catch (error) { summary.errors.push(`${entry.rel}: ${error.message}`); }
        continue;
      }

      // A leftover view hardlink of a managed file must never be adopted as a
      // new file:
      // - the inode belongs to a trashed row of this user -> leftover after a
      //   web-UI trash (the physical file moved, the projection link stayed);
      // - the inode matches no row at all but we previously created this
      //   canonical link -> ghost of a permanently deleted file (once the row
      //   and its physical copy are gone, only the projection link remains).
      const trashHit = trashByInode.get(key);
      const tombHit = tombstoneHit(userId, stat);
      if (process.env.DUMPBOX_SMB_VIEW_DEBUG === '1') {
        console.error(`[SMB view dbg] entry=${entry.rel} key=${key} dev=${stat.dev} ino=${stat.ino} size=${stat.size} mtime=${stat.mtimeMs} mapped=${!!mapped} trashHit=${!!trashHit} tomb=${tombHit}`);
      }
      if (trashHit && Number(trashHit.row.user_id) === userId) { deletes.push(entry); continue; }
      if (tombstoneHit(userId, stat)) { deletes.push(entry); continue; }

      // Everything left is a genuine new SMB upload — any filename, including
      // one that resembles the generated stored-name pattern. It is adopted,
      // never silently discarded.
      try {
        const storedName = uniqueStoredName(name);
        const physicalFolder = logicalToSubtreeDir(folder);
        ensurePhysicalFolderTree(activeRoot, userId, folder);
        const userPhysical = ensureUserSubtree(activeRoot, userId);
        const physical = path.join(userPhysical, physicalFolder, storedName);
        if (fs.existsSync(physical)) throw new Error('generated storage name collision');
        const doAdopt = () => {
          fs.renameSync(entry.full, physical);
          // Re-stat after the rename: the writer may have flushed more bytes
          // between the walk stat and now. Any still-open handle keeps writing
          // to this inode afterwards; the canonical-link reconciliation above
          // corrects the size on a later sync.
          const fresh = fs.statSync(physical);
          const inserted = db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
            VALUES(?,?,?,?,?,?,?,?)`)
            .run(name, storedName, fresh.size, mimeFor(name), new Date(now()).toISOString(), folder, userId, 'subtree');
          const id = Number(inserted.lastInsertRowid);
          inodeMap.bindFileInode(fresh.dev, fresh.ino, id);
          fs.linkSync(physical, entry.full);
          noteLink(id, userId, entry.rel);
          recordAudit(userId, 'file.upload', id);
        };
        if (stat.size > 0) {
          const reservation = reserveUserQuota(db, userId, stat.size, { operation: 'smb-view' });
          try { consumeQuotaReservation(db, reservation.id, userId, doAdopt); }
          catch (error) { releaseQuotaReservation(reservation.id, userId); throw error; }
        } else {
          doAdopt();
        }
        summary.imported += 1;
      } catch (error) { summary.errors.push(`${entry.rel}: ${error.message}`); }
    }

    // Missing canonical links mean a delete over SMB — but only when we
    // previously created that link ourselves. The smb_view_links table
    // persists this per row, so it works on the very sync after adoption and
    // across restarts. A row whose inode is still present elsewhere in the
    // view is a rename/move (handled above), and a wholesale disappearance is
    // refused (bulk guard) instead of destroying user data.
    const trashedIds = new Set();
    for (const [viewRel, { row }] of expected) {
      if (fs.existsSync(path.join(viewRoot, viewRel))) continue;
      // mappedRowIds rows are those tot a walked view entry whose inode maps an
      // active row (rename/move/stale-alias). A row whose canonical entry is
      // merely missing has no walked entry, so it is not in mappedRowIds and
      // falls through to the delete path below — that is the genuine SMB
      // unlink case we must convert into a DumpBox trash. Skipping mapped
      // rows here keeps genuine renames/moves (already classified above) out
      // of the delete sweep.
      if (mappedRowIds.has(Number(row.id))) continue;
      if (externalMovedIds.has(Number(row.id))) continue;
      if (linkRel(Number(row.id)) !== viewRel) continue;
      deletes.push({ rel: viewRel, full: path.join(viewRoot, viewRel), missingLinkFor: row });
    }
    const realDeletes = deletes.filter(item => !item.missingLinkFor || GENERATED.test(path.basename(item.rel)) || !fs.existsSync(item.full));
    const missingRowDeletes = realDeletes.filter(item => item.missingLinkFor);
    if (missingRowDeletes.length > MAX_BULK_DELETES) {
      summary.errors.push('Refusing bulk deletion: too many view entries disappeared at once');
    } else {
      for (const item of realDeletes) {
        const row = item.missingLinkFor;
        if (!row) { try { fs.unlinkSync(item.full); summary.removedStale += 1; } catch {} continue; }
        try {
          // Flat trash layout identical to managed-file-store / storage-ownership:
          // <trashRoot>/u<uid>/<stored_name> — the folder stays in DB metadata,
          // so restore downloads and retention cleanup resolve the same path.
          const trashRel = relPathForRow(row, 'trash');
          const trashPath = path.join(trashRoot, trashRel);
          fs.mkdirSync(path.dirname(trashPath), { recursive: true, mode: 0o700 });
          fs.renameSync(physicalFull(row), trashPath);
          const changed = db.prepare('UPDATE files SET trashed_at=? WHERE id=? AND user_id=? AND trashed_at IS NULL')
            .run(new Date(now()).toISOString(), row.id, row.user_id);
          if (changed.changes === 1) trashedIds.add(Number(row.id));
          inodeMap.unbindAllForFile(row.id);
          forgetLink(Number(row.id));
          recordAudit(Number(row.user_id), 'file.trash', row.id);
          summary.trashed += 1;
        } catch (error) { summary.errors.push(`${item.rel}: ${error.message}`); }
      }
    }

    // Project canonical hardlinks for any active row whose view entry is
    // missing for reasons other than an SMB delete or rename (e.g. a fresh
    // sync after API-side changes). Existing links with a matching inode are
    // left alone so a client's open handles are not disturbed.
    for (const [viewRel, { row, physical }] of expected) {
      const target = path.join(viewRoot, viewRel);
      if (fs.existsSync(target)) continue;
      if (mappedRowIds.has(Number(row.id))) continue;
      if (trashedIds.has(Number(row.id))) continue;
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.linkSync(physical, target);
        noteLink(Number(row.id), Number(row.user_id), viewRel);
        summary.linked += 1;
      } catch (error) { summary.errors.push(`${viewRel}: ${error.message}`); }
    }

    lastResult = { ok: summary.errors.length === 0, summary };
    return lastResult;
  }

  function sync() {
    if (syncing) return chain;
    syncing = true;
    chain = chain.then(() => { try { return syncOnce(); } finally { syncing = false; } });
    return chain;
  }

  function start() {
    if (watcher) return { ok: true, already: true };
    const reason = ready();
    if (reason) return { ok: false, reason };
    try {
      watcher = fs.watch(viewRoot, { recursive: true }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => { sync().catch(error => log('error', `sync failed: ${error.message}`)); }, WATCH_DEBOUNCE_MS);
      });
      watcher.on('error', error => log('error', `watch error: ${error.message}`));
    } catch (error) { return { ok: false, reason: error.message }; }
    // fs.watch recursive does not see changes inside directories created after
    // the watch starts, so a low-frequency poll also runs.
    pollTimer = setInterval(() => { sync().catch(error => log('error', `sync failed: ${error.message}`)); }, 5000);
    pollTimer.unref();
    log('log', `watching ${viewRoot}`);
    return { ok: true };
  }

  function stop() {
    clearTimeout(timer);
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (watcher) { watcher.close(); watcher = null; }
    return { ok: true };
  }

  return Object.freeze({
    sync,
    start,
    stop,
    userDir,
    notePermanentDeletes: recordTombstones,
    tombstones: recordTombstones,
    forgetRow,
    get health() { return { enabled: true, viewRoot, ...lastResult, watching: !!watcher }; }
  });
}

module.exports = { createSmbView, MARKER, GENERATED, assertSameDevice, TOMBSTONE_TTL_MS, INODE_REUSE_SLACK_MS };
