'use strict';

/**
 * Storage reconciler — keeps SQLite metadata coherent with direct filesystem
 * writes (SMB, host tools). It only ever looks inside the active storage root.
 *
 * Phase 2A identity model:
 *  - fs_inodes maps (dev, ino) -> file_id, so renames/moves performed outside
 *    the app preserve identity instead of deleting and re-registering.
 *  - fs_dir_inodes maps (dev, ino) -> (user_id, folder); when a directory
 *    appears at a new path with a known inode, descendant rows are rewritten to
 *    the new path (rename/move cascade).
 *  - Re-import short-circuit: a known inode (or an exact stored-name match)
 *    updates the existing row rather than creating a duplicate.
 *  - Own-write filter: dot-prefixed names (temporary files, atomic
 *    replacements, staged uploads, pending-delete dirs) are never reconciled.
 *
 * Layout awareness (Phase 2B): entries under `u<userId>/` belong to that user;
 * SMB entries created directly at the share root are relocated by
 * `normalizeRootEntries()` into `u<userId>/FILES/` (same-FS rename, inode and
 * ownership preserved) so the physical tree matches the logical one. Flat
 * entries that predate the subtree layout are left in place, logged to
 * `summary.skipped`, and still resolve through the `relPathForRow` legacy
 * branch — no migration is required for settled data.
 */

const fs = require('node:fs');
const path = require('node:path');

const { reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation } = require('./quota');
const { createInodeMap } = require('./inode-map');
const {
  STORAGE_ROOT_SUBTREE,
  STORAGE_ROOT_LEGACY,
  SMB_TOP_DUMP,
  SMB_TOP_FILES,
  isOwnerSegment,
  ownerIdFromSegment,
  ownerSegment,
  ensureUserSubtree,
  logicalToSubtreeDir,
  logicalToSubtreeRel,
  relPathForRow
} = require('./storage-ownership');

const RECONCILE_FOLDER = '@smb';
const SYSTEM_ACTOR = 'system:reconciler';

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  zip: 'application/zip', mp4: 'video/mp4', mkv: 'video/x-matroska',
  webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg',
  wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg'
};

function mimeFor(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

class StorageReconciler {
  constructor({ db, audit, activeRoot, trashRoot, intervalMs = 60 * 1000, now = Date.now, onChange = null } = {}) {
    if (!db || !activeRoot) throw new TypeError('StorageReconciler needs db and activeRoot');
    this.db = db;
    this.auditService = audit;
    this.onChange = typeof onChange === 'function' ? onChange : null;
    this.refreshState = new Map(); // userId -> { at, signature }
    this.activeRoot = path.resolve(activeRoot);
    this.trashRoot = trashRoot ? path.resolve(trashRoot) : null;
    this.intervalMs = Math.max(5000, Math.min(24 * 60 * 60 * 1000, Number(intervalMs) || 60 * 1000));
    this.now = now;
    this.timer = null;
    this.running = false;
    this.busy = false;
    this.inodes = createInodeMap(db);
    // Consecutive-scan absence counters for stable deletion decisions.
    this.missing = new Map();
  }

  start() {
    if (this.running) return this;
    this.running = true;
    _activeInstance = this;
    this.timer = setInterval(() => { this.scan().catch(() => {}); }, this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    this.scan().catch(() => {});
    return this;
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return this;
  }

  adminId() {
    const row = this.db.prepare("SELECT id FROM users WHERE role='ADMIN' ORDER BY id LIMIT 1").get();
    return row ? Number(row.id) : null;
  }

  /**
   * Cheap directory fingerprint used to avoid full scans on every website
   * request. Creating, deleting or renaming a directory changes its parent's
   * mtime; that is enough to detect SMB-side folder changes without walking
   * the whole storage tree. The periodic scan remains the fallback for missed
   * events (file writes, copy tools, overflowed watchers).
   */
  dirSignature(userId) {
    const userDir = path.join(this.activeRoot, `u${Number(userId)}`);
    const parts = [];
    const walk = dir => {
      let st, entries;
      try {
        st = fs.statSync(dir);
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        parts.push(`${dir}:missing`);
        return;
      }
      parts.push(`${dir}:${st.mtimeMs}:${st.ino}`);
      // Creating/renaming/deleting an entry changes its parent directory's
      // mtime. Walk directories only (never stat every file) so a change in a
      // deeply nested folder is still detected without a full-disk scan.
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name));
      }
    };
    walk(userDir);
    return parts.join('|');
  }

  /** Rescan only when this user's directory fingerprint changed recently. */
  async scanIfChanged(userId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) return false;
    const MIN_INTERVAL_MS = 3000;
    const now = this.now();
    const state = this.refreshState.get(id) || { at: 0, signature: null, forceNext: false };
    if (now - state.at < MIN_INTERVAL_MS) return false;
    const signature = this.dirSignature(id);
    state.at = now;
    if (signature === state.signature && !state.forceNext) {
      this.refreshState.set(id, state);
      return false;
    }
    // A genuine fingerprint change earns its own follow-up scan; a pending
    // forced scan from an earlier change must not be consumed by it.
    const wasForced = signature === state.signature && state.forceNext;
    this.refreshState.set(id, { at: now, signature, forceNext: false });
    try {
      await this.scan();
      // A deletion is only committed after two consecutive absences. Run one
      // follow-up scan so a removed file/dir is reconciled promptly even when
      // the directory fingerprint no longer changes after the first scan.
      this.refreshState.set(id, { at: this.now(), signature, forceNext: !wasForced });
      return true;
    } catch (error) {
      // Let the next website request retry instead of caching a stale state.
      this.refreshState.set(id, { at: 0, signature: null, forceNext: false });
      throw error;
    }
  }

  /**
   * SMB clients may create entries at the share root (`u<id>/`), outside the
   * FILES/ tree. A logical folder has exactly one physical home, so those
   * entries are relocated into `FILES/` with a same-filesystem rename (inode,
   * ownership and Trash identity are preserved). Collisions are reported and
   * left untouched — an existing file is never overwritten.
   */
  normalizeRootEntries(summary) {
    let owners;
    try {
      owners = fs.readdirSync(this.activeRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const owner of owners) {
      if (!owner.isDirectory() || owner.isSymbolicLink() || !isOwnerSegment(owner.name)) continue;
      const userId = ownerIdFromSegment(owner.name);
      const ownerDir = path.join(this.activeRoot, owner.name);
      const filesDir = path.join(ownerDir, SMB_TOP_FILES);
      let dirents;
      try {
        dirents = fs.readdirSync(ownerDir, { withFileTypes: true });
      } catch (error) {
        summary.errors.push(`Could not read ${owner.name}: ${error.message}`);
        continue;
      }
      for (const entry of dirents) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        if (entry.name === SMB_TOP_DUMP || entry.name === SMB_TOP_FILES) continue;
        const target = path.join(filesDir, entry.name);
        if (fs.existsSync(target)) {
          const reason = `SMB root entry collides with FILES/${entry.name}`;
          const existing = this.db.prepare('SELECT id FROM import_errors WHERE user_id=? AND stored_name=? AND folder=? AND resolved_at IS NULL').get(userId, entry.name, '');
          if (!existing) {
            this.db.prepare('INSERT INTO import_errors(user_id,stored_name,folder,reason,created_at) VALUES(?,?,?,?,?)')
              .run(userId, entry.name, '', reason, new Date(this.now()).toISOString());
          }
          summary.errors.push(`${owner.name}/${entry.name}: ${reason}; left in place`);
          continue;
        }
        try {
          fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
          fs.renameSync(path.join(ownerDir, entry.name), target);
          summary.relocated.push(`${owner.name}/${entry.name} -> FILES/${entry.name}`);
          this.recordAudit('storage.reconcile.relocate', 'file', `${owner.name}/${entry.name}`, 'success', { userId });
        } catch (error) {
          summary.errors.push(`Could not relocate ${owner.name}/${entry.name}: ${error.message}`);
        }
      }
    }
  }

  ensureFolderTree(userId, relDir) {
    if (!relDir) return;
    const parts = relDir.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const exists = this.db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get(acc, userId);
      if (!exists) {
        this.db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
          .run(part, acc, new Date(this.now()).toISOString(), userId);
      }
    }
  }

  registerFile(storedName, size, userId, folder = '', storageRoot = STORAGE_ROOT_LEGACY) {
    const reservation = reserveUserQuota(this.db, userId, size, { operation: 'reconcile' });
    try {
      return consumeQuotaReservation(this.db, reservation.id, userId, () => {
        const result = this.db.prepare(`INSERT INTO files(original_name, stored_name, size, mime, created_at, folder, user_id, storage_root)
          VALUES(?,?,?,?,?,?,?,?)`)
          .run(storedName, storedName, size, mimeFor(storedName), new Date(this.now()).toISOString(), folder, userId, storageRoot);
        return { storedName, size, id: Number(result.lastInsertRowid) };
      });
    } catch (error) {
      releaseQuotaReservation(this.db, reservation.id, userId);
      throw error;
    }
  }

  recordAudit(action, targetType, targetId, result = 'success', extra = {}) {
    if (!this.auditService?.record) return;
    try {
      this.auditService.record(null, {
        action,
        targetType,
        targetId,
        result,
        actorLabel: SYSTEM_ACTOR,
        ...extra
      });
    } catch {
      // Audit failures must never break reconciliation convergence.
    }
  }

  async scan() {
    if (this.busy) return null;
    this.busy = true;
    const summary = { registered: [], relocated: [], updated: [], removed: [], trashed: [], revived: [], pruned: [], skipped: [], errors: [] };
    try {
      let entries;
      try {
        entries = fs.readdirSync(this.activeRoot, { withFileTypes: true });
      } catch (error) {
        summary.errors.push(`Could not read storage root: ${error.message}`);
        return summary;
      }
      const adminId = this.adminId();
      if (!adminId) {
        summary.errors.push('No administrator account available for reconciliation');
        return summary;
      }
      this.normalizeRootEntries(summary);

      // Record the fingerprints covered by this full scan so a website request
      // does not immediately repeat the same work from the request path.
      const scannedAt = this.now();
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const match = /^u(\d+)$/.exec(entry.name);
        if (!match) continue;
        const uid = Number(match[1]);
        if (!Number.isSafeInteger(uid) || uid < 1) continue;
        this.refreshState.set(uid, { at: scannedAt, signature: this.dirSignature(uid), forceNext: false });
      }

      const rows = this.db.prepare('SELECT id, stored_name, size, folder, user_id, storage_root FROM files WHERE trashed_at IS NULL').all();
      const byStored = new Map(rows.map(row => [row.stored_name, row]));
      const byId = new Map(rows.map(row => [row.id, row]));
      const trashedRows = this.db.prepare('SELECT id, stored_name, folder, user_id FROM files WHERE trashed_at IS NOT NULL').all();
      const trashedByStored = new Map(trashedRows.map(row => [row.stored_name, row]));
      const foldersBefore = this.db.prepare('SELECT id, path, user_id FROM folders').all();
      const onDisk = new Set();
      const seenInodes = new Set();
      const seenDirInodes = new Set();
      const deferred = new Set();
      const createdDuringScan = new Set();
      const STABLE_AGE_MS = 2000;

      const recycleRootFor = userId => path.join(this.activeRoot, `.recycle-u${userId}`);
      const markResolved = (userId, storedName, folder) => {
        this.db.prepare('UPDATE import_errors SET resolved_at=? WHERE user_id=? AND stored_name=? AND folder=? AND resolved_at IS NULL')
          .run(new Date(this.now()).toISOString(), userId, storedName, folder);
      };
      const recordImportError = (userId, storedName, folder, reason) => {
        const existing = this.db.prepare('SELECT id FROM import_errors WHERE user_id=? AND stored_name=? AND folder=? AND resolved_at IS NULL').get(userId, storedName, folder);
        if (existing) return;
        this.db.prepare('INSERT INTO import_errors(user_id,stored_name,folder,reason,created_at) VALUES(?,?,?,?,?)')
          .run(userId, storedName, folder, reason, new Date(this.now()).toISOString());
      };

      const dumpFolder = '@dump';
      const logicalFolderFor = (ns, relRelative, isDir) => {
        // DUMP is a real hierarchy: a file inside DUMP/Go belongs to the
        // '@dump/Go' folder, matching what the website shows. Only files
        // directly under DUMP/ belong to the virtual '@dump' root.
        if (ns === 'dump') {
          if (isDir) return `${dumpFolder}/${relRelative}`;
          const slash = relRelative.lastIndexOf('/');
          return slash === -1 ? dumpFolder : `${dumpFolder}/${relRelative.slice(0, slash)}`;
        }
        if (ns === 'files') return isDir ? relRelative : (relRelative.includes('/') ? relRelative.slice(0, relRelative.lastIndexOf('/')) : '');
        // Entries still at the share root (relocation refused or failed) have
        // no logical home; skip them instead of inventing a broken path.
        return null;
      };

      const walk = (dirRel, absolute, ownerId, ownerRel = '', ns = 'root') => {
        let dirents;
        try {
          dirents = fs.readdirSync(absolute, { withFileTypes: true });
        } catch (error) {
          summary.skipped.push(dirRel || '<root>');
          return;
        }
        for (const entry of dirents) {
          // Own-write filter: dot-prefixed entries are internal (staged
          // uploads, atomic replacements, pending-delete dirs, lock files).
          if (entry.name.startsWith('.')) continue;
          if (entry.isSymbolicLink()) continue;
          const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
          const relRelative = ownerRel ? rel.slice(ownerRel.length + 1) : rel;

          if (entry.isDirectory()) {
            // User subtree boundaries are owned by the user they name.
            let dirOwner = ownerId;
            if (dirRel === '' && isOwnerSegment(entry.name)) {
              dirOwner = ownerIdFromSegment(entry.name);
              ensureUserSubtree(this.activeRoot, dirOwner, { lockRoots: true });
              walk(entry.name, path.join(absolute, entry.name), dirOwner, entry.name);
              continue;
            }
            // SMB namespace containers (DUMP / FILES) inside a user subtree are
            // structural, not user-facing folders: no rows, no inode binding.
            if (dirRel === ownerRel && (entry.name === SMB_TOP_DUMP || entry.name === SMB_TOP_FILES)) {
              // The container is structural, not a logical folder: children are
              // addressed relative to it (ownerRel = container path).
              walk(rel, path.join(absolute, entry.name), dirOwner, rel,
                entry.name === SMB_TOP_DUMP ? 'dump' : 'files');
              continue;
            }
            const folder = logicalFolderFor(ns, relRelative, true);
            let stat;
            try {
              stat = fs.statSync(path.join(absolute, entry.name));
            } catch (error) {
              summary.skipped.push(rel);
              walk(rel, path.join(absolute, entry.name), dirOwner, ownerRel, ns);
              continue;
            }
            if (folder !== null) {
              const binding = this.inodes.setDirInode(stat.dev, stat.ino, dirOwner, folder);
              if (binding.binding === 'conflict') {
                summary.errors.push(`Directory inode conflict at ${rel} (existing owner ${binding.existing.userId})`);
              } else {
                if (binding.binding === 'updated') {
                  this.renameCascade(binding.previous, folder, dirOwner, summary, rel);
                } else {
                  try {
                    this.ensureFolderTree(dirOwner, folder);
                    createdDuringScan.add(`${dirOwner}|${folder}`);
                  } catch (error) {
                    summary.errors.push(`Could not register directory ${rel}: ${error.message}`);
                  }
                }
              }
            }
            walk(rel, path.join(absolute, entry.name), dirOwner, ownerRel, ns);
            continue;
          }

          if (!entry.isFile()) continue;
          const folder = logicalFolderFor(ns, relRelative, false);
          if (folder === null) {
            summary.skipped.push(`${rel} (outside DUMP/FILES)`);
            continue;
          }
          const storageRoot = ownerRel ? STORAGE_ROOT_SUBTREE : STORAGE_ROOT_LEGACY;
          onDisk.add(`${folder}/${entry.name}`);

          let stat;
          try {
            stat = fs.statSync(path.join(absolute, entry.name));
          } catch (error) {
            summary.skipped.push(rel);
            continue;
          }
          const inoKey = `${stat.dev}:${stat.ino}`;
          if (seenInodes.has(inoKey)) continue; // hardlink: already processed
          seenInodes.add(inoKey);

          if ((this.now() - stat.mtimeMs) < STABLE_AGE_MS) {
            // Still being written (SMB upload in flight): defer adoption so a
            // partial file is never registered with a bogus size.
            deferred.add(`${folder}/${entry.name}`);
            continue;
          }

          const mappedId = this.inodes.getFileIdByInode(stat.dev, stat.ino);
          let known = mappedId !== null ? byId.get(mappedId) : null;
          const exactName = byStored.get(entry.name);

          if (known && mappedId !== null) {
            // Identity match: preserve the row, refresh mutable fields.
            const changed = [];
            if (known.folder !== folder) changed.push('folder');
            if (known.stored_name !== entry.name) changed.push('stored_name');
            if (known.size !== stat.size) changed.push('size');
            if (known.storage_root !== storageRoot) changed.push('storage_root');
            if (changed.length) {
              try {
                this.db.prepare('UPDATE files SET stored_name=?, folder=?, size=?, storage_root=? WHERE id=?')
                  .run(entry.name, folder, stat.size, storageRoot, known.id);
                summary.updated.push(`${rel} (${changed.join(',')})`);
              } catch (error) {
                summary.errors.push(`Could not update identity row ${rel}: ${error.message}`);
              }
            }
            markResolved(ownerId, entry.name, folder);
            continue;
          }

          if (exactName) {
            // Exact stored-name match (stored_name is globally unique): this is
            // the same logical file rediscovered after a rename/move, or a
            // re-import. Adopt the row and bind the inode. Never transfer
            // ownership across users; legacy rows physically live at the flat
            // root regardless of owner, so those are adopted without moving
            // them between owners.
            if (exactName.user_id !== ownerId) {
              if (exactName.storage_root === STORAGE_ROOT_SUBTREE) {
                summary.errors.push(`Stored-name collision across owners at ${rel}`);
                continue;
              }
              try {
                this.db.prepare('UPDATE files SET size=? WHERE id=?')
                  .run(stat.size, exactName.id);
                this.inodes.bindFileInode(stat.dev, stat.ino, exactName.id);
                summary.updated.push(`${rel} (legacy adopted)`);
              } catch (error) {
                summary.errors.push(`Could not bind legacy re-import ${rel}: ${error.message}`);
              }
              continue;
            }
            try {
              this.db.prepare('UPDATE files SET folder=?, size=?, storage_root=? WHERE id=?')
                .run(folder, stat.size, storageRoot, exactName.id);
              this.inodes.bindFileInode(stat.dev, stat.ino, exactName.id);
              summary.updated.push(`${rel} (re-import bound)`);
            } catch (error) {
              summary.errors.push(`Could not bind re-import ${rel}: ${error.message}`);
            }
            markResolved(ownerId, entry.name, folder);
            continue;
          }

          // A trashed file rediscovered on disk (e.g. restored behind the app's
          // back by SMB): revive the row instead of creating a duplicate.
          const trashed = trashedByStored.get(entry.name);
          if (trashed && trashed.user_id === ownerId) {
            try {
              this.db.prepare('UPDATE files SET trashed_at=NULL, folder=?, size=?, storage_root=? WHERE id=?')
                .run(folder, stat.size, storageRoot, trashed.id);
              this.inodes.bindFileInode(stat.dev, stat.ino, trashed.id);
              summary.updated.push(`${rel} (trashed file revived)`);
            } catch (error) {
              summary.errors.push(`Could not revive trashed file ${rel}: ${error.message}`);
            }
            markResolved(ownerId, entry.name, folder);
            continue;
          }

          try {
            const registered = this.registerFile(entry.name, stat.size, ownerId, folder, storageRoot);
            try {
              this.inodes.bindFileInode(stat.dev, stat.ino, registered.id);
            } catch (error) {
              summary.errors.push(`Could not bind inode for ${rel}: ${error.message}`);
            }
            summary.registered.push(rel);
            markResolved(ownerId, entry.name, folder);
          } catch (error) {
            recordImportError(ownerId, entry.name, folder, error.message);
            summary.errors.push(`Could not register ${rel}: ${error.message}`);
          }
        }
      };

      const scanTx = this.db.transaction(() => {
        walk('', this.activeRoot, adminId);
        // Remove/trash metadata for rows whose physical file is gone.
        for (const row of rows) {
          const key = `${row.folder}/${row.stored_name}`;
          if (onDisk.has(key) || deferred.has(key)) continue;
          // If the inode was still seen during this walk at some path, the
          // physical file exists (rename/move already handled it).
          const ino = this.inodes.getInodeByFileId(row.id);
          if (ino && seenInodes.has(`${ino.dev}:${ino.ino}`)) continue;

          // SMB deletes land in the vfs_recycle repository first; move them
          // into DumpBox's Trash area instead of silently deleting the row.
          // The repository mirrors paths relative to the SMB share root
          // (the user segment), so subtree rows drop their u<id>/ prefix.
          const recycledRel = row.storage_root === STORAGE_ROOT_SUBTREE
            ? logicalToSubtreeRel(row.folder, row.stored_name)
            : relPathForRow(row, 'active');
          const recycled = path.join(recycleRootFor(row.user_id), recycledRel);
          if (this.trashRoot && fs.existsSync(recycled)) {
            try {
              const trashTarget = path.join(this.trashRoot, relPathForRow(row, 'trash'));
              fs.mkdirSync(path.dirname(trashTarget), { recursive: true, mode: 0o700 });
              fs.renameSync(recycled, trashTarget);
              this.db.prepare('UPDATE files SET trashed_at=? WHERE id=?')
                .run(new Date(this.now()).toISOString(), row.id);
              this.inodes.unbindAllForFile(row.id);
              this.recordAudit('storage.reconcile.trash', 'file', key);
              summary.trashed.push(key);
              continue;
            } catch (error) {
              summary.errors.push(`Could not move recycled file ${key} to trash: ${error.message}`);
              // Fall through to deletion handling below.)
            }
          }

          // Consecutive scans must witness absence before a row is deleted, so
          // a file temporarily moved out from under the scanner (or a stale
          // scan snapshot) can never destroy metadata.
          const misses = (this.missing.get(row.id) || 0) + 1;
          if (misses < 2) {
            this.missing.set(row.id, misses);
            continue;
          }
          this.missing.delete(row.id);
          try {
            this.db.prepare('DELETE FROM files WHERE id=?').run(row.id);
            this.inodes.unbindAllForFile(row.id);
            this.recordAudit('storage.reconcile.remove', 'file', key);
            summary.removed.push(key);
          } catch (error) {
            summary.errors.push(`Could not remove metadata for ${key}: ${error.message}`);
          }
        }
        // Prune folder rows whose physical directory vanished (SMB rmdir).
        for (const folderRow of foldersBefore) {
          // '@dump' is a virtual root with no physical directory; nested
          // '@dump/<name>' rows are real directories and must be pruned when
          // SMB removes them, just like FILES folders.
          if (folderRow.path === '@dump') continue;
          // Legacy internal namespace rows are never user-facing: drop them
          // once no file still references them.
          if (folderRow.path === RECONCILE_FOLDER || folderRow.path.startsWith(`${RECONCILE_FOLDER}/`)) {
            const legacyFiles = this.db.prepare(
              'SELECT COUNT(*) AS c FROM files WHERE user_id=? AND (folder=? OR folder LIKE ?)'
            ).get(folderRow.user_id, folderRow.path, `${folderRow.path}/%`).c;
            if (legacyFiles === 0) {
              this.db.prepare('DELETE FROM folders WHERE user_id=? AND path=?').run(folderRow.user_id, folderRow.path);
              this.db.prepare('DELETE FROM fs_dir_inodes WHERE user_id=? AND folder=?').run(folderRow.user_id, folderRow.path);
              summary.pruned.push(folderRow.path);
            }
            continue;
          }
          if (createdDuringScan.has(`${folderRow.user_id}|${folderRow.path}`)) continue;
          const physical = path.join(this.activeRoot, ownerSegment(folderRow.user_id), logicalToSubtreeDir(folderRow.path));
          let stat;
          try {
            stat = fs.statSync(physical);
          } catch (error) {
            stat = null;
          }
          if (stat && stat.isDirectory()) continue;
          // Keep rows that still own files (active or trashed): only truly
          // empty, vanished directories can be pruned.
          const childCount = this.db.prepare(
            'SELECT COUNT(*) AS c FROM files WHERE user_id=? AND (folder=? OR folder LIKE ?)'
          ).get(folderRow.user_id, folderRow.path, `${folderRow.path}/%`).c;
          if (childCount > 0) continue;
          try {
            this.db.prepare('DELETE FROM folders WHERE user_id=? AND (path=? OR path LIKE ?)')
              .run(folderRow.user_id, folderRow.path, `${folderRow.path}/%`);
            this.db.prepare('DELETE FROM fs_dir_inodes WHERE user_id=? AND folder=?')
              .run(folderRow.user_id, folderRow.path);
            this.recordAudit('storage.reconcile.prune', 'folder', folderRow.path);
            summary.pruned.push(folderRow.path);
          } catch (error) {
            summary.errors.push(`Could not prune folder ${folderRow.path}: ${error.message}`);
          }
        }
      });
      scanTx();

      // Tell the running web app when disk changed outside it so open Files
      // tabs refresh immediately instead of waiting for their periodic poll.
      const changed = ['registered', 'relocated', 'updated', 'removed', 'trashed', 'revived', 'pruned']
        .some(key => summary[key].length > 0);
      if (changed && this.onChange) {
        try {
          const userIds = this.db.prepare('SELECT id FROM users').all().map(row => Number(row.id));
          this.onChange(userIds);
        } catch {
          // Notification is best-effort; metadata is already committed.
        }
      }

      return summary;
    } finally {
      this.busy = false;
    }
  }

  renameCascade(previous, next, userId, summary, rel) {
    try {
      const tx = this.db.transaction(() => {
        // Rewrite only the leading path segment: replace() would also corrupt
        // repeated segments deeper in the path (e.g. a/a -> b/b).
        const folderUpdate = this.db.prepare(
          `UPDATE folders SET path=? || substr(path, length(?)+1), name=CASE WHEN path=? THEN ? ELSE name END
           WHERE user_id=? AND (path=? OR substr(path, 1, length(?)+1)=? || '/')`
        );
        folderUpdate.run(next, previous, previous, next, userId, previous, previous, previous);
        const fileUpdate = this.db.prepare(
          `UPDATE files SET folder=? || substr(folder, length(?)+1)
           WHERE user_id=? AND (folder=? OR substr(folder, 1, length(?)+1)=? || '/')`
        );
        fileUpdate.run(next, previous, userId, previous, previous, previous);
      });
      tx();
      summary.updated.push(`${rel} (directory moved ${previous} -> ${next})`);
    } catch (error) {
      summary.errors.push(`Could not cascade directory move ${previous} -> ${next}: ${error.message}`);
    }
  }
}

let _activeInstance = null;

/** Throttled full rescan request (used by fanotify overflow/event hooks). */
let _rescanQueued = false;
function requestRescan() {
  if (_rescanQueued || !_activeInstance) return;
  _rescanQueued = true;
  setImmediate(async () => {
    try { await _activeInstance.scan(); }
    catch {} finally { _rescanQueued = false; }
  });
}

/** Schedule an on-demand refresh without blocking the website request.
 *  The reconciler's own busy flag prevents overlapping scans; the periodic
 *  timer remains the fallback if this deferred scan cannot run. */
function refreshForUser(userId) {
  const instance = _activeInstance;
  if (!instance || !instance.running) return false;
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  setImmediate(() => { instance.scanIfChanged(id).catch(() => {}); });
  return true;
}

module.exports = { StorageReconciler, RECONCILE_FOLDER, SYSTEM_ACTOR, requestRescan, refreshForUser };
