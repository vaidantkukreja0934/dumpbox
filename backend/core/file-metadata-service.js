'use strict';

const { folderExistsForUser } = require('./db');

function createFileMetadataService({ db, cleanFolderPath, audit, managedFiles }) {
  function recordRequiredAudit(req, event) {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { return audit.record(req, event); }
    catch (cause) { throw Object.assign(new Error('Security audit service is unavailable', { cause }), { status: 503, code: 'AUDIT_UNAVAILABLE' }); }
  }

  function rename({ req, userId, fileId, requestedName }) {
    const id = Number(fileId), ownerId = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('File ID is invalid'), { status: 400, code: 'INVALID_FILE_ID' });
    if (typeof requestedName !== 'string') throw Object.assign(new Error('File name is invalid'), { status: 400, code: 'INVALID_FILE_NAME' });
    const name = requestedName.trim();
    if (!name || name === '.' || name === '..' || name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(name)) throw Object.assign(new Error('File name is invalid'), { status: 400, code: 'INVALID_FILE_NAME' });
    return db.transaction(() => {
      const current = db.prepare('SELECT id,original_name,folder FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(id, ownerId);
      if (!current) throw Object.assign(new Error('File not found'), { status: 404, code: 'NOT_FOUND' });
      const extension = require('node:path').extname(current.original_name);
      const finalName = require('node:path').extname(name) ? name : name + extension;
      const changed = db.prepare('UPDATE files SET original_name=? WHERE id=? AND user_id=? AND original_name=? AND folder=? AND trashed_at IS NULL')
        .run(finalName, id, ownerId, current.original_name, current.folder);
      if (changed.changes !== 1) throw Object.assign(new Error('File changed during rename'), { status: 409, code: 'CONFLICT' });
      recordRequiredAudit(req, { action: 'file.rename', targetType: 'file', targetId: id, result: 'success' });
      return { id, name: finalName };
    }).immediate();
  }

  function move({ req, userId, fileId, requestedFolder = '' }) {
    const id = Number(fileId), ownerId = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('File ID is invalid'), { status: 400, code: 'INVALID_FILE_ID' });
    let folder;
    try { folder = cleanFolderPath(requestedFolder); }
    catch (error) { throw Object.assign(new Error(error.message), { status: 400, code: 'INVALID_PATH' }); }
    return db.transaction(() => {
      const current = db.prepare('SELECT id,stored_name,storage_root,folder FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(id, ownerId);
      if (!current) throw Object.assign(new Error('File not found'), { status: 404, code: 'NOT_FOUND' });
      if (folder && !folderExistsForUser(folder, ownerId)) throw Object.assign(new Error('Destination folder not found'), { status: 404, code: 'DESTINATION_NOT_FOUND' });
      const changed = db.prepare('UPDATE files SET folder=? WHERE id=? AND user_id=? AND folder=? AND trashed_at IS NULL')
        .run(folder, id, ownerId, current.folder);
      if (changed.changes !== 1) throw Object.assign(new Error('File changed during move'), { status: 409, code: 'CONFLICT' });
      if (managedFiles && folder !== current.folder) {
        const sourceRow = { user_id: ownerId, stored_name: current.stored_name, storage_root: current.storage_root || 'subtree', folder: current.folder };
        const destRow = { user_id: ownerId, stored_name: current.stored_name, storage_root: current.storage_root || 'subtree', folder };
        try { managedFiles.relocateOwned(sourceRow, destRow); }
        catch (error) { throw Object.assign(new Error('Could not relocate file storage'), { status: 409, code: 'CONFLICT', cause: error }); }
      }
      recordRequiredAudit(req, { action: 'file.move', targetType: 'file', targetId: id, result: 'success' });
      return { id, folderPath: folder };
    }).immediate();
  }

  return Object.freeze({ rename, move });
}

module.exports = { createFileMetadataService };
