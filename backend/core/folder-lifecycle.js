'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { escapeLike } = require('./db');
const { assertUserQuota } = require('./quota');
const { cleanupPendingFileDeletes } = require('./file-lifecycle');

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function moveWithinAreaNoReplace(source, destination) {
  const sourceInfo = fs.lstatSync(source);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) throw fail(409, 'UNSAFE_FILE', 'Managed content is not a regular file');
  fs.linkSync(source, destination);
  try { fs.unlinkSync(source); }
  catch (error) {
    try {
      const targetInfo = fs.lstatSync(destination);
      if (targetInfo.dev === sourceInfo.dev && targetInfo.ino === sourceInfo.ino) fs.unlinkSync(destination);
    } catch (rollbackError) { error.rollbackError = rollbackError; }
    throw error;
  }
}

function createFolderLifecycle({ db, managedFiles, activeRoot, trashRoot, audit, dumpFolder = '@dump', onMutation = null, onPermanentDelete = null, onTrashStart = null, onTrashed = null }) {
  const activePending = path.join(activeRoot, '.dumpbox-delete-pending');
  const trashPending = path.join(trashRoot, '.dumpbox-delete-pending');
  const userIdOf = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);

  function notifyMutation() {
    if (typeof onMutation === 'function') {
      try { onMutation(); } catch { /* projection refresh must never break storage ops */ }
    }
  }

  function recordAudit(req, action, folderId) {
    if (typeof audit?.record !== 'function') throw fail(503, 'AUDIT_UNAVAILABLE', 'Security audit service is unavailable');
    try { audit.record(req, { action, targetType: 'folder', targetId: String(folderId), result: 'success' }); }
    catch (cause) { throw Object.assign(fail(503, 'AUDIT_UNAVAILABLE', 'Security audit service is unavailable'), { cause }); }
  }

  function subtree(userId, rootPath) {
    const prefix = `${rootPath}/`;
    const folders = db.prepare(`SELECT id,name,path,created_at FROM folders
      WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\') ORDER BY LENGTH(path),path COLLATE NOCASE,id`)
      .all(userId, rootPath, `${escapeLike(prefix)}%`);
    const files = db.prepare(`SELECT id,user_id,stored_name,size,folder,trashed_at,storage_root FROM files
      WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
      .all(userId, rootPath, `${escapeLike(prefix)}%`);
    return { folders, files };
  }

  function assertNoActiveShares(userId, snapshot, files) {
    const now = new Date().toISOString();
    const folderIds = snapshot.map(folder => folder.id);
    for (const folderId of folderIds) {
      if (db.prepare(`SELECT 1 FROM folder_shares WHERE folder_id=? AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at>?) LIMIT 1`).get(folderId, now)) {
        throw fail(409, 'FOLDER_HAS_ACTIVE_SHARES', 'Revoke active folder shares before moving the folder to Trash');
      }
    }
    for (const file of files) {
      if (db.prepare(`SELECT 1 FROM shares WHERE file_id=? AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at>?) LIMIT 1`).get(file.id, now)) {
        throw fail(409, 'FOLDER_HAS_ACTIVE_SHARES', 'Revoke active file shares before moving the folder to Trash');
      }
    }
    const activeBundle = db.prepare(`SELECT 1 FROM share_bundle_items i JOIN share_bundles b ON b.id=i.bundle_id
      WHERE b.revoked_at IS NULL AND (b.expires_at IS NULL OR b.expires_at>?)
        AND (i.folder_id IN (${folderIds.map(() => '?').join(',') || 'NULL'})
          OR i.file_id IN (${files.map(() => '?').join(',') || 'NULL'})) LIMIT 1`)
      .get(now, ...folderIds, ...files.map(file => file.id));
    if (activeBundle) throw fail(409, 'FOLDER_HAS_ACTIVE_SHARES', 'Revoke active bundle shares before moving the folder to Trash');
  }

  function removeInactiveShares(snapshot, files) {
    const folderIds = snapshot.map(folder => folder.id);
    const fileIds = files.map(file => file.id);
    const affected = db.prepare(`SELECT DISTINCT bundle_id FROM share_bundle_items
      WHERE folder_id IN (${folderIds.map(() => '?').join(',') || 'NULL'})
        OR file_id IN (${fileIds.map(() => '?').join(',') || 'NULL'})`).all(...folderIds, ...fileIds);
    db.prepare(`DELETE FROM shares WHERE file_id IN (${fileIds.map(() => '?').join(',') || 'NULL'})`).run(...fileIds);
    db.prepare(`DELETE FROM folder_shares WHERE folder_id IN (${folderIds.map(() => '?').join(',') || 'NULL'})`).run(...folderIds);
    db.prepare(`DELETE FROM share_bundle_items WHERE folder_id IN (${folderIds.map(() => '?').join(',') || 'NULL'})
      OR file_id IN (${fileIds.map(() => '?').join(',') || 'NULL'})`).run(...folderIds, ...fileIds);
    for (const { bundle_id: bundleId } of affected) {
      if (!db.prepare('SELECT 1 FROM share_bundle_items WHERE bundle_id=? LIMIT 1').get(bundleId)) {
        db.prepare('DELETE FROM share_bundles WHERE id=?').run(bundleId);
      }
    }
  }

  function trashOne(folderId, userId, { req = null } = {}) {
    if (!Number.isSafeInteger(Number(folderId)) || Number(folderId) < 1) throw fail(400, 'INVALID_FOLDER_ID', 'Folder ID is invalid');
    const staged = [];
    const now = new Date().toISOString();
    let trashId = null;
    let result;
    try {
      result = db.transaction(() => {
        const root = db.prepare('SELECT id,name,path,created_at FROM folders WHERE id=? AND user_id=?').get(folderId, userId);
        if (!root) return null;
        const { folders, files } = subtree(userId, root.path);
        if (!folders.length || folders[0].id !== root.id) throw fail(409, 'FOLDER_CHANGED', 'Folder tree changed during Trash operation');
        assertNoActiveShares(userId, folders, files);

        fs.mkdirSync(activePending, { recursive: true, mode: 0o700 });
        const pendingInfo = fs.lstatSync(activePending);
        if (pendingInfo.isSymbolicLink() || !pendingInfo.isDirectory()) throw fail(503, 'STORAGE_UNAVAILABLE', 'Folder Trash recovery area is unsafe');
        const tombstoneItems = [];
        for (const file of files.filter(row => row.trashed_at === null)) {
          const source = managedFiles.ownerPath(file, 'active');
          const info = fs.lstatSync(source);
          if (info.isSymbolicLink() || !info.isFile()) throw fail(409, 'CONTENT_UNAVAILABLE', 'A file in this folder is unavailable');
          tombstoneItems.push({ userId, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
          const destination = managedFiles.ownerPath(file, 'trash');
          if (fs.existsSync(destination)) throw fail(409, 'TRASH_CONFLICT', 'A file already exists at the Trash destination');
          const pendingName = `${file.id}-${Date.now()}-${process.pid}-${staged.length}`;
          const pendingPath = path.join(activePending, pendingName);
          moveWithinAreaNoReplace(source, pendingPath);
          staged.push({ file, source, pendingPath });
        }
        // Tombstone staged inodes before the metadata commit, mirroring
        // file-lifecycle trashOne: a view sync in the cleanup window must
        // not adopt leftover view hardlinks as new uploads.
        if (typeof onTrashStart === 'function') {
          try { onTrashStart(tombstoneItems); } catch { /* projection bookkeeping must never break trash */ }
        }

        const bytes = files.filter(row => row.trashed_at === null).reduce((sum, file) => sum + Number(file.size || 0), 0);
        const inserted = db.prepare(`INSERT INTO folder_trash
          (user_id,original_path,folder_snapshot_json,restore_file_ids_json,trashed_bytes,created_at)
          VALUES(?,?,?,?,?,?)`).run(userId, root.path,
          JSON.stringify(folders.map(({ name, path: folderPath, created_at }) => ({ name, path: folderPath, createdAt: created_at }))),
          JSON.stringify(staged.map(item => item.file.id)), bytes, now);
        trashId = Number(inserted.lastInsertRowid);
        for (const { file } of staged) {
          if (db.prepare('UPDATE files SET trashed_at=? WHERE id=? AND user_id=? AND trashed_at IS NULL').run(now, file.id, userId).changes !== 1) {
            throw fail(409, 'FOLDER_CHANGED', 'A file changed during the folder Trash operation');
          }
        }
        removeInactiveShares(folders, files);
        db.prepare(`DELETE FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')`)
          .run(userId, root.path, `${escapeLike(`${root.path}/`)}%`);
        recordAudit(req, 'folder.trash', trashId);
        return { id: trashId, name: root.name, originalPath: root.path, folderCount: folders.length,
          fileCount: files.length, bytes, trashedAt: now, cleanupPending: staged.length > 0 };
      }).immediate();
    } catch (error) {
      try { cleanupPendingFileDeletes(db, activeRoot, trashRoot); }
      catch (recoveryError) { error.recoveryError = recoveryError; }
      throw error;
    }
    if (!result) return null;
    try { cleanupPendingFileDeletes(db, activeRoot, trashRoot); }
    catch (error) { console.error('[DumpBox folder Trash] Recovery is pending:', error.code || error.message); }
    result.cleanupPending = staged.some(item => fs.existsSync(item.pendingPath));
    notifyMutation();
    if (typeof onTrashed === 'function') {
      try { for (const item of staged) onTrashed(Number(item.file.id)); } catch { /* projection bookkeeping must never break trash */ }
    }
    return result;
  }

  function list(userId, { limit = 50, cursor = null, req = null } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw fail(400, 'INVALID_LIMIT', 'limit must be from 1 to 200');
    return db.transaction(() => {
      const rows = cursor === null
        ? db.prepare(`SELECT id,original_path,folder_snapshot_json,restore_file_ids_json,trashed_bytes,created_at
            FROM folder_trash WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(userId, limit + 1)
        : db.prepare(`SELECT id,original_path,folder_snapshot_json,restore_file_ids_json,trashed_bytes,created_at
            FROM folder_trash WHERE user_id=? AND id<? ORDER BY id DESC LIMIT ?`).all(userId, cursor, limit + 1);
      if (typeof audit?.record !== 'function') throw fail(503, 'AUDIT_UNAVAILABLE', 'Security audit service is unavailable');
      try { audit.record(req, { action: 'folder.trash.list', targetType: 'user', targetId: String(userId), result: 'success' }); }
      catch (cause) { throw Object.assign(fail(503, 'AUDIT_UNAVAILABLE', 'Security audit service is unavailable'), { cause }); }
      const hasMore = rows.length > limit;
      const data = rows.slice(0, limit).map(row => {
        let folders = [], fileIds = [];
        try { folders = JSON.parse(row.folder_snapshot_json); } catch {}
        try { fileIds = JSON.parse(row.restore_file_ids_json); } catch {}
        return { id: row.id, name: folders[0]?.name || path.posix.basename(row.original_path),
          originalPath: row.original_path, folderCount: Array.isArray(folders) ? folders.length : 0,
          fileCount: Array.isArray(fileIds) ? fileIds.length : 0, bytes: Number(row.trashed_bytes), trashedAt: row.created_at };
      });
      return { data, page: { nextCursor: hasMore ? Buffer.from(String(rows[limit - 1].id)).toString('base64url') : null, hasMore } };
    }).immediate();
  }

  function restoreOne(trashId, userId, { req = null } = {}) {
    if (!Number.isSafeInteger(Number(trashId)) || Number(trashId) < 1) throw fail(400, 'INVALID_TRASH_ID', 'Folder Trash ID is invalid');
    const staged = [];
    let result;
    try {
      result = db.transaction(() => {
        const entry = db.prepare(`SELECT * FROM folder_trash WHERE id=? AND user_id=?`).get(trashId, userId);
        if (!entry) return null;
        let folders, fileIds;
        try { folders = JSON.parse(entry.folder_snapshot_json); fileIds = JSON.parse(entry.restore_file_ids_json); }
        catch { throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record cannot be restored'); }
        if (!Array.isArray(folders) || !folders.length || !Array.isArray(fileIds) ||
            folders.some(folder => !folder || typeof folder.name !== 'string' || typeof folder.path !== 'string' || typeof folder.createdAt !== 'string') ||
            fileIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record cannot be restored');
        const sortedFolders = [...folders].sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
        if (sortedFolders[0].path !== entry.original_path) throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record root does not match');
        const snapshotPaths = new Set();
        for (const folder of sortedFolders) {
          const segments = folder.path.split('/');
          if (segments.some(part => !part || part === '.' || part === '..' || part.includes('\\') || /[\x00-\x1f\x7f]/.test(part))) {
            throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record contains an invalid path');
          }
          if (folder.path !== entry.original_path && !folder.path.startsWith(`${entry.original_path}/`)) {
            throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record escapes its root');
          }
          if (snapshotPaths.has(folder.path)) throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record contains duplicate paths');
          const name = segments.at(-1);
          if (name !== folder.name) throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record name does not match its path');
          if (folder.path !== entry.original_path && !snapshotPaths.has(path.posix.dirname(folder.path))) {
            throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record is missing a parent folder');
          }
          const existing = db.prepare('SELECT name FROM folders WHERE user_id=? AND path=?').get(userId, folder.path);
          if (existing && existing.name !== folder.name) throw fail(409, 'FOLDER_CONFLICT', 'A different folder now occupies the original path');
          snapshotPaths.add(folder.path);
        }
        if (new Set(fileIds).size !== fileIds.length) throw fail(409, 'TRASH_RECORD_INVALID', 'Folder Trash record contains duplicate files');

        const restoreFiles = [];
        for (const id of fileIds) {
          const file = db.prepare(`SELECT id,user_id,stored_name,size,folder,storage_root FROM files WHERE id=? AND user_id=? AND trashed_at IS NOT NULL`).get(id, userId);
          if (!file) continue;
          const source = managedFiles.ownerPath(file, 'trash');
          let info;
          try { info = fs.lstatSync(source); }
          catch (error) {
            if (error.code === 'ENOENT') throw fail(410, 'CONTENT_UNAVAILABLE', 'A file in folder Trash is unavailable');
            throw error;
          }
          if (info.isSymbolicLink() || !info.isFile()) throw fail(410, 'CONTENT_UNAVAILABLE', 'A file in folder Trash is unavailable');
          const destination = managedFiles.ownerPath(file, 'active');
          if (fs.existsSync(destination)) throw fail(409, 'RESTORE_CONFLICT', 'A file already exists at the original location');
          restoreFiles.push({ file, source });
        }
        const totalBytes = restoreFiles.reduce((sum, item) => sum + Number(item.file.size || 0), 0);
        assertUserQuota(db, userId, totalBytes);

        fs.mkdirSync(trashPending, { recursive: true, mode: 0o700 });
        const pendingInfo = fs.lstatSync(trashPending);
        if (pendingInfo.isSymbolicLink() || !pendingInfo.isDirectory()) throw fail(503, 'STORAGE_UNAVAILABLE', 'Folder Trash recovery area is unsafe');
        for (const item of restoreFiles) {
          const pendingPath = path.join(trashPending, `${item.file.id}-${Date.now()}-${process.pid}-${staged.length}`);
          moveWithinAreaNoReplace(item.source, pendingPath);
          staged.push({ ...item, pendingPath });
        }

        for (const folder of sortedFolders) {
          if (db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=?').get(userId, folder.path)) continue;
          const parent = path.posix.dirname(folder.path);
          if (parent !== '.' && parent !== dumpFolder && !db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=?').get(userId, parent)) {
            throw fail(409, 'PARENT_FOLDER_MISSING', 'The original parent folder is unavailable');
          }
          db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)').run(folder.name, folder.path, folder.createdAt, userId);
        }
        for (const item of staged) {
          if (db.prepare('UPDATE files SET trashed_at=NULL WHERE id=? AND user_id=? AND trashed_at IS NOT NULL').run(item.file.id, userId).changes !== 1) {
            throw fail(409, 'FOLDER_CHANGED', 'A file changed during folder restore');
          }
        }
        if (db.prepare('DELETE FROM folder_trash WHERE id=? AND user_id=?').run(entry.id, userId).changes !== 1) {
          throw fail(409, 'FOLDER_CHANGED', 'Folder Trash entry changed during restore');
        }
        recordAudit(req, 'folder.restore', entry.id);
        return { id: entry.id, originalPath: entry.original_path, folderCount: folders.length,
          restoredFileCount: staged.length, cleanupPending: staged.length > 0 };
      }).immediate();
    } catch (error) {
      try { cleanupPendingFileDeletes(db, activeRoot, trashRoot); }
      catch (recoveryError) { error.recoveryError = recoveryError; }
      throw error;
    }
    if (!result) return null;
    try { cleanupPendingFileDeletes(db, activeRoot, trashRoot); }
    catch (error) { console.error('[DumpBox folder restore] Recovery is pending:', error.code || error.message); }
    result.cleanupPending = staged.some(item => fs.existsSync(item.pendingPath));
    notifyMutation();
    return result;
  }

  function deleteExpired({ retentionDays, now = Date.now(), batchSize = 100 } = {}) {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) throw new RangeError('Trash retention must be an integer from 0 to 3650 days');
    if (retentionDays === 0) return { count: 0, disabled: true };
    const cutoff = new Date(now - retentionDays * 86400000).toISOString();
    const rows = db.prepare('SELECT id,user_id,restore_file_ids_json FROM folder_trash WHERE created_at<? ORDER BY created_at,id LIMIT ?').all(cutoff, batchSize);
    if (!rows.length) return { count: 0, disabled: false };
    // The folder_trash records are permanently gone; tombstone the contents'
    // inodes so no leftover view hardlink can be adopted afterwards. The
    // files themselves stay individually trashed for file-lifecycle expiry.
    const tombstoneItems = [];
    for (const row of rows) {
      let fileIds = [];
      try { fileIds = JSON.parse(row.restore_file_ids_json); } catch { continue; }
      if (!Array.isArray(fileIds)) continue;
      for (const fileId of fileIds) {
        try {
          const file = db.prepare('SELECT id,user_id,stored_name,storage_root,folder FROM files WHERE id=? AND user_id=?').get(fileId, row.user_id);
          if (!file) continue;
          const info = fs.lstatSync(managedFiles.ownerPath(file, 'trash'));
          if (info.isFile() && !info.isSymbolicLink()) {
            tombstoneItems.push({ userId: Number(row.user_id), dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
          }
        } catch { /* already gone: nothing left to tombstone */ }
      }
    }
    const remove = db.transaction(() => {
      for (const row of rows) db.prepare('DELETE FROM folder_trash WHERE id=?').run(row.id);
      return rows.length;
    });
    const count = remove.immediate();
    if (typeof onPermanentDelete === 'function' && tombstoneItems.length) {
      try { onPermanentDelete(tombstoneItems); } catch { /* projection bookkeeping must never break deletion */ }
    }
    notifyMutation();
    return { count, disabled: false };
  }

  return Object.freeze({ trashOne, list, restoreOne, deleteExpired, userIdOf });
}

module.exports = { createFolderLifecycle };
