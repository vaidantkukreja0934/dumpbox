'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ownership = require('./storage-ownership');
const crypto = require('node:crypto');
const { assertUserQuota } = require('./quota');
const { throwIfAborted } = require('./cancellation');

function moveNoReplace(source, destination) {
  const sourceInfo = fs.lstatSync(source);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) throw new Error('Recovery source is not a regular file');
  try {
    fs.linkSync(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // A hard link cannot cross volumes. Copy to a private temporary file on
    // the destination volume, then claim the final path atomically so a crash
    // never exposes a partially copied recovery file as the destination.
    const temporary = path.join(path.dirname(destination),
      `.dumpbox-recovery-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`);
    let linked = false;
    try {
      fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
      const currentSource = fs.lstatSync(source);
      if (currentSource.isSymbolicLink() || !currentSource.isFile() ||
          currentSource.dev !== sourceInfo.dev || currentSource.ino !== sourceInfo.ino) {
        throw Object.assign(new Error('Recovery source changed during copy'), { code: 'ESTALE' });
      }
      fs.linkSync(temporary, destination);
      linked = true;
      const sourceBeforeUnlink = fs.lstatSync(source);
      if (sourceBeforeUnlink.isSymbolicLink() || !sourceBeforeUnlink.isFile() ||
          sourceBeforeUnlink.dev !== sourceInfo.dev || sourceBeforeUnlink.ino !== sourceInfo.ino) {
        throw Object.assign(new Error('Recovery source changed before removal'), { code: 'ESTALE' });
      }
      fs.unlinkSync(source);
    } catch (moveError) {
      if (linked) {
        try {
          const tempInfo = fs.lstatSync(temporary);
          const destinationInfo = fs.lstatSync(destination);
          if (tempInfo.dev === destinationInfo.dev && tempInfo.ino === destinationInfo.ino) fs.unlinkSync(destination);
        } catch (rollbackError) { moveError.rollbackError = rollbackError; }
      }
      throw moveError;
    } finally {
      try { fs.unlinkSync(temporary); } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          // The destination and source remain recoverable; preserve the
          // cleanup failure for the caller rather than hiding it.
          if (!linked) throw cleanupError;
        }
      }
    }
    return;
  }
  try {
    fs.unlinkSync(source);
  } catch (error) {
    try {
      const a = fs.lstatSync(source), b = fs.lstatSync(destination);
      if (a.dev === b.dev && a.ino === b.ino) fs.unlinkSync(destination);
    } catch (rollbackError) { error.rollbackError = rollbackError; }
    throw error;
  }
}

function sameFileContents(leftPath, rightPath) {
  const leftInfo = fs.lstatSync(leftPath);
  const rightInfo = fs.lstatSync(rightPath);
  if (leftInfo.isSymbolicLink() || rightInfo.isSymbolicLink() ||
      !leftInfo.isFile() || !rightInfo.isFile() || leftInfo.size !== rightInfo.size) return false;
  let left;
  let right;
  try {
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    left = fs.openSync(leftPath, fs.constants.O_RDONLY | noFollow);
    right = fs.openSync(rightPath, fs.constants.O_RDONLY | noFollow);
    const openedLeft = fs.fstatSync(left);
    const openedRight = fs.fstatSync(right);
    if (!openedLeft.isFile() || !openedRight.isFile() ||
        openedLeft.dev !== leftInfo.dev || openedLeft.ino !== leftInfo.ino ||
        openedRight.dev !== rightInfo.dev || openedRight.ino !== rightInfo.ino ||
        openedLeft.size !== openedRight.size) return false;
    const leftBuffer = Buffer.allocUnsafe(64 * 1024);
    const rightBuffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < openedLeft.size) {
      const requested = Math.min(leftBuffer.length, openedLeft.size - offset);
      const leftBytes = fs.readSync(left, leftBuffer, 0, requested, offset);
      const rightBytes = fs.readSync(right, rightBuffer, 0, requested, offset);
      if (leftBytes !== rightBytes || leftBytes === 0 ||
          !leftBuffer.subarray(0, leftBytes).equals(rightBuffer.subarray(0, rightBytes))) return false;
      offset += leftBytes;
    }
    return true;
  } finally {
    if (left !== undefined) fs.closeSync(left);
    if (right !== undefined) fs.closeSync(right);
  }
}

function cleanupPendingFileDeletes(db, activeRoot, trashRoot, { signal = null } = {}) {
  const roots = [...new Set([activeRoot, trashRoot].map(root => path.resolve(root)))];
  for (const root of roots) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Storage root is invalid');
    const info = fs.lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Storage root is unsafe');
  }
  const referenced = db.prepare('SELECT id,stored_name,storage_root,user_id,trashed_at,folder FROM files WHERE id=? LIMIT 1');
  let recovered = 0;
  for (const root of roots) {
    throwIfAborted(signal);
    const directory = path.join(root, '.dumpbox-delete-pending');
    let rootInfo;
    try { rootInfo = fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error('Pending deletion area is unsafe');
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      throwIfAborted(signal);
      if (!entry.isFile() || entry.isSymbolicLink() || !/^(\d+)-(\d+)-(\d+)-(\d+)$/.test(entry.name)) continue;
      const fileId = Number(entry.name.split('-', 1)[0]);
      if (!Number.isSafeInteger(fileId)) continue;
      const target = path.join(directory, entry.name);
      const info = fs.lstatSync(target);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      const row = referenced.get(fileId);
      if (!row) {
        fs.unlinkSync(target);
        recovered++;
        continue;
      }
      if (typeof row.stored_name !== 'string' || !row.stored_name || row.stored_name.includes('/') ||
          row.stored_name.includes('\\') || /[\x00-\x1f\x7f]/.test(row.stored_name) || row.stored_name === '.' || row.stored_name === '..') continue;
      const destinationRoot = row.trashed_at ? trashRoot : activeRoot;
      const destination = path.join(destinationRoot, ownership.relPathForRow(row, row.trashed_at ? 'trash' : 'active'));
      // Recovery reads the folder from metadata; never let a corrupted row
      // escape the storage root while resolving its original location.
      const relative = path.relative(destinationRoot, destination);
      if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) continue;
      if (fs.existsSync(destination)) {
        // A previous cross-volume attempt may have committed its destination
        // before failing to remove the staged source. Retire the duplicate
        // only when both regular files have identical contents; preserve any
        // conflicting destination for explicit recovery instead of overwriting.
        if (sameFileContents(target, destination)) {
          fs.unlinkSync(target);
          recovered++;
        }
        continue;
      }
      moveNoReplace(target, destination);
      recovered++;
    }
  }
  return recovered;
}

function createFileLifecycle({ db, managedFiles, activeRoot, trashRoot, audit = null, dumpFolder = '@dump', onMutation = null, onPermanentDelete = null, onTrashStart = null, onTrashed = null }) {
  const pendingDir = path.join(trashRoot, '.dumpbox-delete-pending');
  function notifyMutation() {
    if (typeof onMutation === 'function') {
      try { onMutation(); } catch { /* projection refresh must never break storage ops */ }
    }
  }
  function recordLifecycleAudit(req, action, targetType, targetId) {
    if (!audit || typeof audit.record !== 'function') {
      throw Object.assign(new Error('Audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    }
    try {
      audit.record(req, { action, targetType, targetId, result: 'success' });
    } catch (error) {
      throw Object.assign(new Error('Could not record permanent deletion'), {
        status: 503, code: 'AUDIT_UNAVAILABLE', cause: error
      });
    }
  }
  function ensureFolderPath(folderPath, userId) {
    if (!folderPath) return;
    const parts = String(folderPath).split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\') ||
        part.length > 255 || /[\x00-\x1f\x7f]/.test(part))) {
      throw Object.assign(new Error('The original folder path is invalid'), { status: 409 });
    }
    let current = '';
    const createdAt = new Date().toISOString();
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (current === dumpFolder) continue;
      const existing = db.prepare('SELECT name FROM folders WHERE user_id=? AND path=?').get(userId, current);
      if (existing) {
        if (existing.name !== part) throw Object.assign(new Error('The original folder path conflicts with another folder'), { status: 409 });
        continue;
      }
      db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
        .run(part, current, createdAt, userId);
    }
  }
  function parkForRecovery(file, sourceArea) {
    const root = sourceArea === 'active' ? activeRoot : trashRoot;
    const directory = path.join(root, '.dumpbox-delete-pending');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirInfo = fs.lstatSync(directory);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error('Pending deletion area is unsafe');
    const source = managedFiles.ownerPath(file, sourceArea);
    for (let index = 0; index < 10; index++) {
      const destination = path.join(directory, `${file.id}-${Date.now()}-${process.pid}-${index}`);
      try { moveNoReplace(source, destination); return; }
      catch (error) { if (error.code !== 'EEXIST' || index === 9) throw error; }
    }
  }

  function removeRecords(files, userId) {
    const remove = db.prepare('DELETE FROM files WHERE id=? AND user_id=? AND trashed_at IS NOT NULL');
    for (const file of files) {
      const bundles = db.prepare('SELECT DISTINCT bundle_id FROM share_bundle_items WHERE file_id=?').all(file.id);
      db.prepare('DELETE FROM shares WHERE file_id=?').run(file.id);
      db.prepare('DELETE FROM share_bundle_items WHERE file_id=?').run(file.id);
      for (const { bundle_id: bundleId } of bundles) {
        if (!db.prepare('SELECT 1 FROM share_bundle_items WHERE bundle_id=? LIMIT 1').get(bundleId)) {
          db.prepare('DELETE FROM share_bundles WHERE id=?').run(bundleId);
        }
      }
      if (remove.run(file.id, userId).changes !== 1) throw Object.assign(new Error('Trash record changed during deletion'), { status: 409 });
    }
  }

  function permanentlyDelete(files, userId, { req = null, action = null, targetType = null, targetId = null, signal = null } = {}) {
    if (!files.length) {
      if (action) db.transaction(() => recordLifecycleAudit(req, action, targetType, targetId)).immediate();
      return { count: 0, cleanupPending: 0 };
    }
    const storageInfo = fs.lstatSync(trashRoot);
    if (storageInfo.isSymbolicLink() || !storageInfo.isDirectory()) throw new Error('Trash storage root is unsafe');
    fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    const dirInfo = fs.lstatSync(pendingDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error('Pending deletion area is unsafe');
    const staged = [];
    const stagedInfo = [];
    try {
      for (const file of files) {
        throwIfAborted(signal);
        const source = managedFiles.ownerPath(file, 'trash');
        const info = fs.lstatSync(source);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('A trashed file is missing or unsafe');
        stagedInfo.push({ userId, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
      }
      for (const file of files) {
        throwIfAborted(signal);
        const source = managedFiles.ownerPath(file, 'trash');
        const target = path.join(pendingDir, `${file.id}-${Date.now()}-${process.pid}-${staged.length}`);
        if (fs.existsSync(target)) throw new Error('Pending deletion name collision');
        moveNoReplace(source, target);
        staged.push({ source, target });
      }
      db.transaction(() => {
        removeRecords(files, userId);
        if (action) recordLifecycleAudit(req, action, targetType, targetId);
      }).immediate();
    } catch (error) {
      for (const entry of staged.slice().reverse()) {
        try { if (fs.existsSync(entry.target) && !fs.existsSync(entry.source)) moveNoReplace(entry.target, entry.source); }
        catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      throw error;
    }
    let cleanupPending = 0;
    for (const entry of staged) {
      try { fs.unlinkSync(entry.target); }
      catch (error) { if (error.code !== 'ENOENT') cleanupPending++; }
    }
    // Remember the deleted physical inodes so the SMB view can tell a leftover
    // hardlink (ghost) from a genuine new upload after a restart.
    if (typeof onPermanentDelete === 'function') {
      try { onPermanentDelete(stagedInfo); } catch { /* projection bookkeeping must never break deletion */ }
    }
    if (typeof onTrashed === 'function') {
      try { for (const file of files) onTrashed(Number(file.id)); } catch { /* projection bookkeeping must never break deletion */ }
    }
    return { count: files.length, cleanupPending };
  }

  function deleteOne(fileId, userId, { req = null } = {}) {
    const file = db.prepare('SELECT id,stored_name,storage_root,user_id FROM files WHERE id=? AND user_id=? AND trashed_at IS NOT NULL').get(fileId, userId);
    if (!file) return null;
    const result = permanentlyDelete([file], userId, { req, action: 'file.permanent_delete', targetType: 'file', targetId: file.id });
    notifyMutation();
    return result;
  }

  function trashOne(fileId, userId, { req = null } = {}) {
    const file = db.prepare('SELECT id,stored_name,storage_root,user_id,folder FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(fileId, userId);
    if (!file) return null;
    const source = managedFiles.ownerPath(file, 'active');
    const destination = managedFiles.ownerPath(file, 'trash');
    if (!fs.existsSync(source)) return { missing: true };
    if (fs.existsSync(destination)) throw Object.assign(new Error('Trash destination already exists'), { status: 409 });
    const info = fs.lstatSync(source);
    managedFiles.moveToTrashOwned(file);
    // Tombstone the moved inode before the metadata commit: a view sync that
    // runs in this window sees the physical file already in trash while the
    // row is still marked active, and must not adopt the leftover hardlink as
    // a brand-new file.
    if (typeof onTrashStart === 'function') {
      try { onTrashStart([{ userId, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }]); }
      catch { /* projection bookkeeping must never break trash */ }
    }
    try {
      db.transaction(() => {
        const changed = db.prepare('UPDATE files SET trashed_at=? WHERE id=? AND user_id=? AND trashed_at IS NULL')
          .run(new Date().toISOString(), fileId, userId).changes;
        if (changed !== 1) throw Object.assign(new Error('File changed during trash operation'), { status: 409 });
        recordLifecycleAudit(req, 'file.trash', 'file', fileId);
      }).immediate();
    } catch (error) {
      try { managedFiles.restoreFromTrashOwned(file); }
      catch (rollbackError) {
        error.rollbackError = rollbackError;
        // The failed rollback may have left the physical file in trash while
        // metadata remains active. Park from its pre-rollback location; startup
        // recovery then transfers it to the metadata-selected volume safely.
        try { parkForRecovery(file, 'trash'); } catch (parkError) { error.recoveryError = parkError; }
      }
      throw error;
    }
    notifyMutation();
    if (typeof onTrashed === 'function') {
      try { onTrashed(Number(fileId)); } catch { /* projection bookkeeping must never break trash */ }
    }
    return { id: fileId };
  }

  function restoreOne(fileId, userId, { req = null, quotaExempt = false } = {}) {
    const file = db.prepare('SELECT id,stored_name,storage_root,user_id,size,folder FROM files WHERE id=? AND user_id=? AND trashed_at IS NOT NULL').get(fileId, userId);
    if (!file) return null;
    const source = managedFiles.ownerPath(file, 'trash');
    const destination = managedFiles.ownerPath(file, 'active');
    if (!fs.existsSync(source)) return { missing: true };
    if (fs.existsSync(destination)) throw Object.assign(new Error('Restore destination already exists'), { status: 409 });
    managedFiles.restoreFromTrashOwned(file);
    try {
      db.transaction(() => {
        // Restores consume active storage again. Check inside the same write
        // transaction as the metadata transition so concurrent uploads or
        // restores cannot both spend the same remaining quota.
        if (!quotaExempt) assertUserQuota(db, userId, Number(file.size || 0));
        ensureFolderPath(file.folder, userId);
        const changed = db.prepare('UPDATE files SET trashed_at=NULL WHERE id=? AND user_id=? AND trashed_at IS NOT NULL')
          .run(fileId, userId).changes;
        if (changed !== 1) throw Object.assign(new Error('File changed during restore operation'), { status: 409 });
        recordLifecycleAudit(req, 'file.restore', 'file', fileId);
      }).immediate();
    } catch (error) {
      try { managedFiles.moveToTrashOwned(file); }
      catch (rollbackError) {
        error.rollbackError = rollbackError;
        // The failed rollback may have left the physical file in active while
        // metadata remains trashed. Park from its pre-rollback location; startup
        // recovery then transfers it to the metadata-selected volume safely.
        try { parkForRecovery(file, 'active'); } catch (parkError) { error.recoveryError = parkError; }
      }
      throw error;
    }
    notifyMutation();
    return { id: fileId };
  }

  function empty(userId, { req = null } = {}) {
    const files = db.prepare('SELECT id,stored_name,storage_root,user_id FROM files WHERE user_id=? AND trashed_at IS NOT NULL ORDER BY id').all(userId);
    const result = permanentlyDelete(files, userId, { req, action: 'trash.empty', targetType: 'user', targetId: userId });
    result.folderCount = db.prepare('DELETE FROM folder_trash WHERE user_id=?').run(userId).changes;
    notifyMutation();
    return result;
  }

  function deleteExpiredTrash({ retentionDays, now = Date.now(), batchSize = 100, signal = null } = {}) {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) {
      throw new RangeError('Trash retention must be an integer from 0 to 3650 days');
    }
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new RangeError('Trash cleanup batch size is invalid');
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('Trash cleanup time is invalid');
    if (retentionDays === 0) return { count: 0, cleanupPending: 0, disabled: true };
    const cutoff = new Date(now - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = db.prepare(`SELECT id,user_id,stored_name,storage_root FROM files
      WHERE trashed_at IS NOT NULL AND trashed_at < ? ORDER BY trashed_at,id LIMIT ?`).all(cutoff, batchSize);
    const byOwner = new Map();
    for (const row of rows) {
      if (!byOwner.has(row.user_id)) byOwner.set(row.user_id, []);
      byOwner.get(row.user_id).push({ id: row.id, stored_name: row.stored_name, storage_root: row.storage_root, user_id: row.user_id });
    }
    let count = 0;
    let cleanupPending = 0;
    for (const [userId, files] of byOwner) {
      throwIfAborted(signal);
      const result = permanentlyDelete(files, userId, { signal });
      count += result.count;
      cleanupPending += result.cleanupPending;
    }
    throwIfAborted(signal);
    const expiredFolders = db.prepare(`DELETE FROM folder_trash WHERE created_at < ? AND id IN (
      SELECT id FROM folder_trash WHERE created_at < ? ORDER BY created_at,id LIMIT ?
    )`).run(cutoff, cutoff, batchSize).changes;
    return { count, cleanupPending, folderCount: expiredFolders, disabled: false };
  }

  return Object.freeze({ trashOne, restoreOne, deleteOne, empty, deleteExpiredTrash });
}

module.exports = { createFileLifecycle, cleanupPendingFileDeletes };
