'use strict';

function createFolder({ db, userId, rawName, rawParent, cleanFolderPath, dumpFolder, audit, req }) {
  const name = String(rawName || '').trim();
  if (!name || name.length > 255 || /[\\/]/.test(name) || name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name)) {
    throw Object.assign(new Error('Invalid folder name'), { status: 400, code: 'INVALID_FOLDER_NAME' });
  }

  let parent;
  try { parent = cleanFolderPath(rawParent || ''); }
  catch (error) { throw Object.assign(error, { status: 400, code: 'INVALID_PATH' }); }

  const path = parent ? `${parent}/${name}` : name;
  if (path.toLowerCase() === String(dumpFolder).toLowerCase()) {
    throw Object.assign(new Error('That name is reserved'), { status: 400, code: 'RESERVED_NAME' });
  }
  // DUMP/FILES are the two immutable virtual roots at any level; a stored
  // folder may never impersonate them (physical DUMP/FILES/ collisions).
  if (name.trim().toLowerCase() === 'dump' || name.trim().toLowerCase() === 'files') {
    throw Object.assign(new Error('That name is reserved for the SMB view'), { status: 400, code: 'RESERVED_NAME' });
  }
  if (typeof audit?.record !== 'function') {
    throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
  }

  const createdAt = new Date().toISOString();
  return db.transaction(() => {
    // DUMP is a virtual root and intentionally has no folders row. It may be
    // selected as the parent for a real, owner-scoped folder.
    if (parent && parent !== dumpFolder && !db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=?').get(userId, parent)) {
      throw Object.assign(new Error('Parent folder not found'), { status: 404, code: 'PARENT_NOT_FOUND' });
    }
    const inserted = db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
      .run(name, path, createdAt, userId);
    const id = Number(inserted.lastInsertRowid);
    try { audit.record(req, { action: 'folder.create', targetType: 'folder', targetId: id, result: 'success' }); }
    catch (cause) { throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause }); }
    return { id, name, path, createdAt };
  }).immediate();
}

module.exports = { createFolder };
