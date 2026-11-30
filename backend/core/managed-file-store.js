'use strict';

/**
 * Compatibility layer for DumpBox's existing flat managed-file layout.
 *
 * Database rows keep their existing `stored_name` values. Logical folder paths
 * remain database metadata and are deliberately not mapped to disk directories.
 * This module does not authorize users or write database records; routes must
 * check ownership/permissions and coordinate database changes with file changes.
 * The files API uses it after checking ownership and performs its own rollback.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createStorageEngine } = require('./storage-engine');

function fail(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function validateStoredName(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255 ||
      value === '.' || value === '..' || value.includes('/') || value.includes('\\') ||
      value.includes('\0') || /[\x00-\x1f\x7f]/.test(value) || path.isAbsolute(value)) {
    throw fail(400, 'Invalid stored filename');
  }
  return value;
}

function createManagedFileStore({ activeRoot, trashRoot, roomsRoot } = {}) {
  const engine = createStorageEngine({ activeRoot, trashRoot, roomsRoot });
  const ownership = require('./storage-ownership');

  function filePath(storedName, area = 'active', allowMissing = false) {
    const safeName = validateStoredName(storedName);
    return engine.resolve(safeName, { area, allowMissing, allowRoot: false });
  }

  // Single choke point for every owned read/write/move/copy: require a
  // complete row before resolving it to a physical path.
  function ownedRel(row, area = 'active') {
    return ownership.relPathForRow(ownership.assertOwnedRowComplete(row, area), area);
  }

  function ownerPath(row, area = 'active', allowMissing = true) {
    const rel = ownedRel(row, area);
    if (area === 'active') ownership.ensureUserSubtree(activeRoot, row.user_id, { lockRoots: true });
    else ownership.ensureUserSubtree(trashRoot, row.user_id);
    return engine.resolve(rel, { area, allowMissing, allowRoot: false });
  }

  function ensureRowParent(row) {
    ownership.ensureUserSubtree(activeRoot, row.user_id, { lockRoots: true });
    ownership.ensurePhysicalFolderTree(activeRoot, row.user_id, row.folder);
  }

  function stat(storedName, { area = 'active' } = {}) {
    return engine.stat(validateStoredName(storedName), { area, allowRoot: false });
  }

  function createReadStream(storedName, { area = 'active', start, end } = {}) {
    return engine.createReadStream(validateStoredName(storedName), {
      area, start, end, allowRoot: false
    });
  }

  function createReadStreamOwned(row, { area = 'active', start, end } = {}) {
    const rel = ownedRel(row, area);
    return engine.createReadStream(rel, { area, start, end, allowRoot: false });
  }

  function readBuffer(storedName, { area = 'active', maxBytes = 4 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('Managed file read limit is invalid');
    const stream = createReadStream(storedName, { area });
    try {
      if (stream.dumpboxStat.size > maxBytes) throw fail(413, 'Managed file exceeds the read limit');
      return fs.readFileSync(stream.fd);
    } finally {
      stream.destroy();
    }
  }

  function readBufferOwned(row, { area = 'active', maxBytes = 4 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('Managed file read limit is invalid');
    const stream = createReadStreamOwned(row, { area });
    try {
      if (stream.dumpboxStat.size > maxBytes) throw fail(413, 'Managed file exceeds the read limit');
      return fs.readFileSync(stream.fd);
    } finally {
      stream.destroy();
    }
  }

  async function writeNew(storedName, readable) {
    return engine.writeStream(validateStoredName(storedName), readable, {
      area: 'active', overwrite: false
    });
  }

  async function writeNewOwned(row, readable) {
    const rel = ownedRel(row, 'active');
    ownership.ensureUserSubtree(activeRoot, row.user_id, { lockRoots: true });
    ownership.ensurePhysicalFolderTree(activeRoot, row.user_id, row.folder);
    return engine.writeStream(rel, readable, {
      area: 'active', overwrite: false
    });
  }

  /**
   * Replace an existing flat stored file with rollback on a failed commit.
   * Callers should serialize mutations of the same storedName and coordinate
   * metadata updates in their own transaction/recovery procedure.
   */
  async function replace(storedName, readable) {
    const name = validateStoredName(storedName);
    const destination = filePath(name, 'active', true);
    const parent = path.dirname(destination);
    const temporary = path.join(parent, `.dumpbox-replace-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`);
    const backup = path.join(parent, `.dumpbox-backup-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`);
    const temporaryName = path.basename(temporary);
    const backupName = path.basename(backup);
    let originalMoved = false;
    let replacementCommitted = false;
    let replacementInfo = null;

    try {
      await pipeline(readable, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      engine.syncFile(temporaryName);
      // Revalidate before moving any existing data.
      const checked = filePath(name, 'active', true);
      if (checked !== destination) throw fail(409, 'Destination changed during replacement');
      let existing = false;
      try {
        const info = fs.lstatSync(destination);
        if (info.isSymbolicLink() || !info.isFile()) throw fail(409, 'Destination is not a regular file');
        existing = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (existing) {
        fs.renameSync(destination, backup);
        originalMoved = true;
        engine.syncFile(backupName);
        engine.syncDirectory('', { area: 'active' });
      }
      try {
        fs.renameSync(temporary, destination);
        replacementCommitted = true;
        replacementInfo = fs.lstatSync(destination);
        engine.syncDirectory('', { area: 'active' });
      } catch (error) {
        throw error;
      }
      const result = stat(name);
      if (originalMoved) {
        // The replacement is durable. Removing the backup is cleanup; a
        // failed cleanup barrier can leave a harmless hidden copy after crash.
        try {
          fs.unlinkSync(backup);
          originalMoved = false;
          engine.syncDirectory('', { area: 'active' });
        } catch (cleanupError) {
          console.error('[DumpBox managed storage] Replacement backup cleanup pending:', cleanupError.message);
        }
      }
      return result;
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      if (originalMoved) {
        try {
          if (replacementCommitted && replacementInfo) {
            const current = fs.lstatSync(destination);
            if (current.dev === replacementInfo.dev && current.ino === replacementInfo.ino) fs.unlinkSync(destination);
          }
          fs.renameSync(backup, destination);
          originalMoved = false;
          engine.syncDirectory('', { area: 'active' });
        } catch (restoreError) {
          error.restoreError = restoreError;
        }
      } else if (replacementCommitted && replacementInfo) {
        try {
          const current = fs.lstatSync(destination);
          if (current.dev === replacementInfo.dev && current.ino === replacementInfo.ino) fs.unlinkSync(destination);
          engine.syncDirectory('', { area: 'active' });
        } catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      if (originalMoved) console.error('[DumpBox managed storage] Replacement backup retained:', backup);
      throw error;
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
      // Never remove a backup unless the original has been restored or the
      // replacement commit completed and the backup was deliberately removed.
    }
  }

  function moveToTrash(storedName) {
    const name = validateStoredName(storedName);
    return engine.move(name, name, { sourceArea: 'active', destinationArea: 'trash' });
  }

  function restoreFromTrash(storedName) {
    const name = validateStoredName(storedName);
    return engine.move(name, name, { sourceArea: 'trash', destinationArea: 'active' });
  }

  function commitStagedUpload(stagedName, storedName) {
    return engine.move(validateStoredName(stagedName), validateStoredName(storedName), {
      sourceArea: 'active', destinationArea: 'active'
    });
  }

  function copyStoredFile(sourceStoredName, destinationStoredName) {
    const source = validateStoredName(sourceStoredName);
    const destination = validateStoredName(destinationStoredName);
    try {
      return engine.copy(source, destination, { sourceArea: 'active', destinationArea: 'active' });
    } catch (error) {
      if (error.code === 'EEXIST') throw fail(409, 'Destination already exists', error.code);
      throw error;
    }
  }

  /**
   * Owner-aware variants (Phase 2B): resolve the physical location from the
   * row's ownership rather than the legacy flat layout. Callers supply the
   * `files` row (or a minimal {user_id, stored_name, storage_root} object).
   */

  function commitStagedUploadOwned(stagedName, row) {
    const staged = validateStoredName(stagedName);
    const rel = ownedRel(row, 'active');
    ownership.ensureUserSubtree(activeRoot, row.user_id, { lockRoots: true });
    ownership.ensurePhysicalFolderTree(activeRoot, row.user_id, row.folder);
    return engine.move(staged, rel, { sourceArea: 'active', destinationArea: 'active' });
  }

  function relocateOwned(sourceRow, destRow) {
    const sourceRel = ownedRel(sourceRow, 'active');
    const targetRel = ownedRel(destRow, 'active');
    ownership.ensureUserSubtree(activeRoot, destRow.user_id, { lockRoots: true });
    ownership.ensurePhysicalFolderTree(activeRoot, destRow.user_id, destRow.folder);
    return engine.move(sourceRel, targetRel, { sourceArea: 'active', destinationArea: 'active' });
  }

  function revertOwnedToStaged(row, stagedName) {
    const staged = validateStoredName(stagedName);
    const rel = ownedRel(row, 'active');
    return engine.move(rel, staged, { sourceArea: 'active', destinationArea: 'active' });
  }

  function moveToTrashOwned(row) {
    const sourceRel = ownership.relPathForRow(row, 'active');
    const targetRel = ownedRel(row, 'trash');
    ownership.ensureUserSubtree(activeRoot, row.user_id, { lockRoots: true });
    ownership.ensureUserSubtree(trashRoot, row.user_id);
    return engine.move(sourceRel, targetRel, { sourceArea: 'active', destinationArea: 'trash' });
  }

  function restoreFromTrashOwned(row) {
    const sourceRel = ownedRel(row, 'trash');
    const targetRel = ownership.relPathForRow(row, 'active');
    ownership.ensureUserSubtree(activeRoot, row.user_id, { lockRoots: true });
    ownership.ensureUserSubtree(trashRoot, row.user_id);
    ownership.ensurePhysicalFolderTree(activeRoot, row.user_id, row.folder);
    return engine.move(sourceRel, targetRel, { sourceArea: 'trash', destinationArea: 'active' });
  }

  function copyStoredFileOwned(sourceRow, destinationRow) {
    const sourceRel = ownedRel(sourceRow, 'active');
    const targetRel = ownedRel(destinationRow, 'active');
    ownership.ensureUserSubtree(activeRoot, sourceRow.user_id, { lockRoots: true });
    ownership.ensureUserSubtree(activeRoot, destinationRow.user_id, { lockRoots: true });
    ownership.ensurePhysicalFolderTree(activeRoot, destinationRow.user_id, destinationRow.folder);
    try {
      return engine.copy(sourceRel, targetRel, { sourceArea: 'active', destinationArea: 'active' });
    } catch (error) {
      if (error.code === 'EEXIST') throw fail(409, 'Destination already exists', error.code);
      throw error;
    }
  }

  function health() {
    return engine.health();
  }

  return Object.freeze({
    validateStoredName,
    resolve: filePath,
    stat,
    createReadStream,
    createReadStreamOwned,
    readBuffer,
    readBufferOwned,
    writeNew,
    writeNewOwned,
    replace,
    moveToTrash,
    restoreFromTrash,
    commitStagedUpload,
    copyStoredFile,
    ownerPath,
    ensureRowParent,
    commitStagedUploadOwned,
    relocateOwned,
    revertOwnedToStaged,
    moveToTrashOwned,
    restoreFromTrashOwned,
    copyStoredFileOwned,
    health
  });
}

module.exports = { createManagedFileStore, validateStoredName };
