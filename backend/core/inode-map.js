'use strict';

/**
 * Persistent inode-to-file identity map (Phase 2A).
 *
 * Purpose:
 *  - Preserve file identity across SMB renames/moves (the inode does not
 *    change when a path changes).
 *  - Short-circuit re-imports: a file that reappears under a new name with a
 *    known inode updates the existing row instead of creating a duplicate.
 *  - Protect against inode reuse: bindings are removed when a file row is
 *    deleted (ON DELETE CASCADE) or explicitly unbound.
 *
 * The map is an accelerator; the reconciler scan remains the source of truth.
 */

function createInodeMap(db) {
  const lookupFile = db.prepare('SELECT file_id FROM fs_inodes WHERE dev=? AND ino=?');
  const lookupFileByFileId = db.prepare('SELECT dev,ino FROM fs_inodes WHERE file_id=?');
  const bindFile = db.prepare(
    'INSERT INTO fs_inodes(dev,ino,file_id,created_at) VALUES(?,?,?,?)'
  );
  const unbindFileByKey = db.prepare('DELETE FROM fs_inodes WHERE dev=? AND ino=? AND file_id=?');
  const unbindFileByFileId = db.prepare('DELETE FROM fs_inodes WHERE file_id=?');

  function getFileIdByInode(dev, ino) {
    const row = lookupFile.get(Number(dev), Number(ino));
    return row ? Number(row.file_id) : null;
  }

  function getInodeByFileId(fileId) {
    const row = lookupFileByFileId.get(Number(fileId));
    return row ? { dev: Number(row.dev), ino: Number(row.ino) } : null;
  }

  function bindFileInode(dev, ino, fileId) {
    const devN = Number(dev);
    const inoN = Number(ino);
    const fileIdN = Number(fileId);
    if (!Number.isSafeInteger(devN) || !Number.isSafeInteger(inoN) ||
        !Number.isSafeInteger(fileIdN) || fileIdN < 1) {
      throw new TypeError('Invalid inode binding');
    }
    // If the file is already bound, keep the first binding (identity).
    const existing = getInodeByFileId(fileIdN);
    if (existing) return existing;
    // If the inode is bound to another live file, this is an inode-reuse or
    // duplicate-hardlink situation: do not overwrite the old binding.
    const other = getFileIdByInode(devN, inoN);
    if (other !== null && other !== fileIdN) return null;
    bindFile.run(devN, inoN, fileIdN, new Date().toISOString());
    return { dev: devN, ino: inoN };
  }

  function unbindFileInode(dev, ino, fileId) {
    const result = unbindFileByKey.run(Number(dev), Number(ino), Number(fileId));
    return result.changes > 0;
  }

  function unbindAllForFile(fileId) {
    return unbindFileByFileId.run(Number(fileId)).changes;
  }

  // --- Directory identity (rename/move cascade support) ---

  const lookupDir = db.prepare('SELECT user_id,folder FROM fs_dir_inodes WHERE dev=? AND ino=?');
  const bindDir = db.prepare(
    'INSERT INTO fs_dir_inodes(dev,ino,user_id,folder,created_at) VALUES(?,?,?,?,?)'
  );
  const updateDirFolder = db.prepare('UPDATE fs_dir_inodes SET folder=? WHERE dev=? AND ino=? AND user_id=?');
  const deleteDir = db.prepare('DELETE FROM fs_dir_inodes WHERE dev=? AND ino=?');

  function getDirByInode(dev, ino) {
    const row = lookupDir.get(Number(dev), Number(ino));
    return row ? { userId: Number(row.user_id), folder: row.folder } : null;
  }

  function setDirInode(dev, ino, userId, folder) {
    const devN = Number(dev);
    const inoN = Number(ino);
    const userIdN = Number(userId);
    const folderN = String(folder);
    if (!Number.isSafeInteger(devN) || !Number.isSafeInteger(inoN) ||
        !Number.isSafeInteger(userIdN) || userIdN < 1) {
      throw new TypeError('Invalid directory inode binding');
    }
    const existing = getDirByInode(devN, inoN);
    if (!existing) {
      bindDir.run(devN, inoN, userIdN, folderN, new Date().toISOString());
      return { binding: 'new' };
    }
    if (existing.userId !== userIdN) {
      // The same directory inode now belongs to a different owner: refuse to
      // re-bind to avoid cross-user path rewrites. The scanner will record the
      // mismatch as an error for explicit recovery.
      return { binding: 'conflict', existing };
    }
    if (existing.folder === folderN) return { binding: 'same' };
    updateDirFolder.run(folderN, devN, inoN, userIdN);
    return { binding: 'updated', previous: existing.folder };
  }

  function unbindDirInode(dev, ino) {
    return deleteDir.run(Number(dev), Number(ino)).changes;
  }

  return Object.freeze({
    getFileIdByInode,
    getInodeByFileId,
    bindFileInode,
    unbindFileInode,
    unbindAllForFile,
    getDirByInode,
    setDirInode,
    unbindDirInode
  });
}

module.exports = { createInodeMap };
