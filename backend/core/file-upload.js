'use strict';

const path = require('node:path');
const { assertUserQuota, consumeQuotaReservation } = require('./quota');
const { inferFileMimeSync } = require('./mime-infer');

const DISK_SLACK_BYTES = 64 * 1024 * 1024; // keep this much free after an upload

function defaultFreeSpaceProvider() {
  // Integrations (scripts/test-disk-full.js) simulate a nearly-full disk by
  // setting this env var before spawning the backend.
  if (process.env.DUMPBOX_TEST_SIMULATE_LOW_DISK === '1') {
    return { freeBytes: 8 * 1024 * 1024 };
  }
  const fs = require('node:fs');
  const activeRoot = require('./storage').ACTIVE;
  const stats = fs.statfsSync(path.dirname(activeRoot));
  return { freeBytes: stats.bavail * stats.bsize };
}

/**
 * Commit staged multipart files under permanent names and persist their records.
 * Filesystem moves are rolled back to their staging names if the SQLite
 * transaction fails, so callers can then apply their normal failed-upload
 * cleanup. The reservation and metadata commit share the same transaction.
 */
function commitUploadedFiles({ db, managedFiles, userId, uploads, folder = '', uniqueStoredName, reservation = null, beforeCommit = null, afterRowsInserted = null, freeSpaceProvider = defaultFreeSpaceProvider }) {
  if (!Array.isArray(uploads) || typeof uniqueStoredName !== 'function') throw new TypeError('Invalid uploaded file batch');
  const ownerId = Number(userId);
  if (!Number.isSafeInteger(ownerId) || ownerId < 1) throw Object.assign(new Error('Account is unavailable'), { status: 401 });
  const totalBytes = uploads.reduce((sum, file) => sum + Number(file?.size || 0), 0);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) throw Object.assign(new Error('Invalid upload size'), { status: 400 });
  if (reservation && totalBytes > Number(reservation.bytes)) throw Object.assign(new Error('Upload exceeded its reserved quota'), { status: 413 });

  const free = freeSpaceProvider();
  if (!free || !Number.isSafeInteger(free.freeBytes) || free.freeBytes < 0) {
    throw Object.assign(new Error('Disk space could not be checked'), { status: 507, code: 'DISK_FULL' });
  }
  if (totalBytes + DISK_SLACK_BYTES > free.freeBytes) {
    const message = totalBytes > 0
      ? 'Not enough free disk space to save this upload. Free some space and try again.'
      : 'The server is running low on free disk space.';
    throw Object.assign(new Error(message), { status: 507, code: 'DISK_FULL' });
  }

  const entries = [];
  const moved = [];
  try {
    for (const file of uploads) {
      // Upgrade generic client-supplied MIME types by sniffing the staged file
      // before it is moved under its permanent name.
      file.mimetype = inferFileMimeSync(managedFiles.resolve(file.filename, 'active'), {
        declaredMime: file.mimetype,
        name: file.originalname
      });
      let storedName;
      let lastError;
      for (let attempt = 0; attempt < 5; attempt++) {
        storedName = uniqueStoredName(file.originalname);
        try {
          managedFiles.commitStagedUploadOwned(file.filename, {
            user_id: ownerId,
            stored_name: storedName,
            storage_root: 'subtree',
            folder
          });
          lastError = null;
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          lastError = error;
        }
      }
      if (lastError) throw lastError;
      moved.push({ stagedName: file.filename, storedName });
      entries.push({ file, storedName });
    }

    const now = new Date().toISOString();
    const insert = db.prepare(`INSERT INTO files
      (original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
      VALUES(?,?,?,?,?,?,?,?)`);
    const transaction = db.transaction(() => {
      if (beforeCommit) beforeCommit();
      const writeRows = () => {
        assertUserQuota(db, ownerId, totalBytes);
        const ids = entries.map(({ file, storedName }) => Number(insert.run(
          file.originalname, storedName, Number(file.size || 0), file.mimetype || null,
          now, folder, ownerId, 'subtree'
        ).lastInsertRowid));
        if (afterRowsInserted) afterRowsInserted(entries.map(({ file, storedName }, index) => ({
          id: ids[index], file, storedName, name: file.originalname,
          size: Number(file.size || 0), mimeType: file.mimetype || null, createdAt: now
        })));
        return ids;
      };
      return reservation
        ? consumeQuotaReservation(db, reservation.id, ownerId, writeRows)
        : writeRows();
    });
    const ids = transaction.immediate();
    return { ids, totalBytes, entries: entries.map(({ file, storedName }, index) => ({
      id: ids[index],
      name: file.originalname, storedName, size: Number(file.size || 0),
      mimeType: file.mimetype || null, createdAt: now
    })) };
  } catch (error) {
    for (const item of moved.reverse()) {
      try {
        managedFiles.revertOwnedToStaged({
          user_id: ownerId,
          stored_name: item.storedName,
          storage_root: 'subtree',
          folder
        }, item.stagedName);
      }
      catch (rollbackError) {
        error.rollbackError ||= rollbackError;
        console.error('[DumpBox upload] Could not restore staged file after failed commit:', item.storedName, rollbackError.message);
      }
    }
    if (error.code === 'ENOSPC' && !error.status) {
      throw Object.assign(new Error('The server disk is full; the upload was not saved. Free some space and try again.'), { status: 507, code: 'DISK_FULL' });
    }
    throw error;
  }
}

module.exports = { commitUploadedFiles };
