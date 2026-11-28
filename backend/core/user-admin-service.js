'use strict';

function deleteUser(db, userId, { actorUserId, recordAudit } = {}) {
  const id = Number(userId);
  const actorId = Number(actorUserId);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw Object.assign(new Error('User ID is invalid'), { status: 400, code: 'INVALID_USER_ID' });
  }
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw Object.assign(new Error('Administrator identity is invalid'), { status: 401, code: 'UNAUTHENTICATED' });
  }
  if (id === actorId) {
    throw Object.assign(new Error('You cannot delete your own account'), { status: 400, code: 'SELF_DELETE_FORBIDDEN' });
  }
  if (typeof recordAudit !== 'function') {
    throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
  }

  db.transaction(() => {
    const current = db.prepare('SELECT id,role,enabled FROM users WHERE id=?').get(id);
    if (!current) throw Object.assign(new Error('User not found'), { status: 404, code: 'NOT_FOUND' });
    if (current.role === 'ADMIN' && Number(current.enabled) === 1) {
      const count = db.prepare("SELECT COUNT(*) c FROM users WHERE role='ADMIN' AND enabled=1 AND id<>?").get(id).c;
      if (Number(count) < 1) throw Object.assign(new Error('Cannot delete the last active admin'), { status: 400, code: 'LAST_ADMIN' });
    }

    const owned = {
      files: db.prepare('SELECT COUNT(*) c FROM files WHERE user_id=?').get(id).c,
      folders: db.prepare('SELECT COUNT(*) c FROM folders WHERE user_id=?').get(id).c,
      notes: db.prepare('SELECT COUNT(*) c FROM notes WHERE user_id=?').get(id).c,
      notebooks: db.prepare('SELECT COUNT(*) c FROM notebooks WHERE user_id=?').get(id).c,
      noteTags: db.prepare('SELECT COUNT(*) c FROM note_tags_def WHERE user_id=?').get(id).c,
      noteTemplates: db.prepare('SELECT COUNT(*) c FROM note_templates WHERE user_id=?').get(id).c,
      shares: db.prepare(`SELECT
        (SELECT COUNT(*) FROM shares WHERE created_by=?) +
        (SELECT COUNT(*) FROM folder_shares WHERE created_by=?) +
        (SELECT COUNT(*) FROM share_bundles WHERE user_id=?) AS c`).get(id, id, id).c,
      rooms: db.prepare('SELECT COUNT(*) c FROM drop_rooms WHERE created_by=?').get(id).c,
      storageProviderTrash: db.prepare('SELECT COUNT(*) c FROM storage_provider_trash WHERE user_id=?').get(id).c,
      storageProviderFiles: db.prepare('SELECT COUNT(*) c FROM storage_provider_usage WHERE user_id=?').get(id).c
    };
    if (Object.values(owned).some(count => Number(count) > 0)) {
      throw Object.assign(new Error('This account still owns data. Move or remove its content before deleting the account.'),
        { status: 409, code: 'USER_HAS_DATA', owned });
    }

    // Do not rely on cascades for credentials stored outside users.
    db.prepare('DELETE FROM webdav_credentials WHERE user_id=?').run(id);
    db.prepare('DELETE FROM device_credentials WHERE user_id=?').run(id);
    db.prepare('DELETE FROM upload_requests WHERE user_id=?').run(id);
    const sessions = db.prepare('SELECT sid,sess FROM sessions').all();
    const deleteSession = db.prepare('DELETE FROM sessions WHERE sid=?');
    for (const row of sessions) {
      try {
        const data = JSON.parse(row.sess);
        if (Number(data?.user?.id) === id) deleteSession.run(row.sid);
      } catch { /* Preserve unrelated malformed sessions for operator review. */ }
    }

    if (db.prepare('DELETE FROM users WHERE id=?').run(id).changes !== 1) {
      throw Object.assign(new Error('User changed during deletion'), { status: 409, code: 'USER_DELETE_CONFLICT' });
    }
    recordAudit(id);
  }).immediate();
  return { id, deleted: true };
}

module.exports = { deleteUser };
