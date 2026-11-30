'use strict';

const crypto = require('node:crypto');
const { requireAccountOwner, accountOwnerId, accountOwnerSessionId } = require('./account-principal');

function sessionHandle(sid) {
  return crypto.createHash('sha256').update(String(sid)).digest('base64url');
}

function parseSession(value) {
  try {
    const session = JSON.parse(value);
    const userId = Number(session?.user?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) return null;
    const expiresAt = session?.cookie?.expires;
    const parsedExpiry = expiresAt ? Date.parse(expiresAt) : null;
    if (parsedExpiry !== null && (!Number.isFinite(parsedExpiry) || parsedExpiry <= Date.now())) return null;
    return { userId, expiresAt: parsedExpiry === null ? null : new Date(parsedExpiry).toISOString() };
  } catch {
    return null;
  }
}

function setPasswordAndRevokeOtherSessions(db, { userId, expectedHash, nextHash, currentSid, onChanged }) {
  if (typeof onChanged !== 'function') throw new TypeError('Password change requires a transactional audit callback');
  const transaction = db.transaction(() => {
    const updated = db.prepare(
      'UPDATE users SET password = ? WHERE id = ? AND password = ?'
    ).run(nextHash, userId, expectedHash);
    if (updated.changes !== 1) return { changed: false, revoked: 0 };

    // A null current session (native bearer request) means revoke every browser session.
    // `sid <> NULL` is never true in SQL, so select all rows instead.
    const rows = currentSid === null || currentSid === undefined
      ? db.prepare('SELECT sid, sess FROM sessions').all()
      : db.prepare('SELECT sid, sess FROM sessions WHERE sid <> ?').all(currentSid);
    const remove = db.prepare('DELETE FROM sessions WHERE sid = ?');
    let revoked = 0;
    for (const row of rows) {
      if (parseSession(row.sess)?.userId === Number(userId)) revoked += remove.run(row.sid).changes;
    }
    const nativeRevoked = revokeNativeSessions(db, userId);
    const webdavRevoked = revokeWebdavCredentials(db, userId);
    const devicesRevoked = revokeDeviceCredentials(db, userId);
    onChanged({ userId: Number(userId), revoked, nativeRevoked, webdavRevoked, devicesRevoked });
    return { changed: true, revoked, nativeRevoked, webdavRevoked, devicesRevoked };
  });
  return transaction.immediate();
}

function revokeNativeSessions(db, userId) {
  // access_token_hash is UNIQUE, so every revoked session needs its own marker.
  return db.prepare(`UPDATE native_sessions SET revoked_at=COALESCE(revoked_at,?),access_token_hash='revoked:' || id
    WHERE user_id=? AND revoked_at IS NULL`).run(Date.now(), userId).changes;
}

function revokeWebdavCredentials(db, userId) {
  return db.prepare(`UPDATE webdav_credentials SET revoked_at=?
    WHERE user_id=? AND revoked_at IS NULL`).run(new Date().toISOString(), userId).changes;
}

function revokeDeviceCredentials(db, userId) {
  return db.prepare(`UPDATE device_credentials SET revoked_at=?
    WHERE user_id=? AND revoked_at IS NULL`).run(new Date().toISOString(), userId).changes;
}

function revokeUserCredentials(db, userId) {
  const rows = db.prepare('SELECT sid, sess FROM sessions').all();
  const remove = db.prepare('DELETE FROM sessions WHERE sid=?');
  let sessions = 0;
  for (const row of rows) {
    if (parseSession(row.sess)?.userId === Number(userId)) sessions += remove.run(row.sid).changes;
  }
  const devices = revokeDeviceCredentials(db, userId);
  const nativeSessions = revokeNativeSessions(db, userId);
  const webdavCredentials = revokeWebdavCredentials(db, userId);
  return { sessions, devices, nativeSessions, webdavCredentials };
}

function listUserSessions(db, userId, currentSid = null) {
  const rows = db.prepare('SELECT sid, sess FROM sessions').all();
  const sessions = [];
  for (const row of rows) {
    const parsed = parseSession(row.sess);
    if (!parsed || parsed.userId !== Number(userId)) continue;
    sessions.push({
      id: sessionHandle(row.sid),
      current: row.sid === currentSid,
      expiresAt: parsed.expiresAt
    });
  }
  sessions.sort((a, b) => Number(b.current) - Number(a.current) || a.id.localeCompare(b.id));
  return sessions;
}

function findUserSession(db, userId, handle) {
  const rows = db.prepare('SELECT sid, sess FROM sessions').all();
  return rows.find(row =>
    sessionHandle(row.sid) === handle && parseSession(row.sess)?.userId === Number(userId)
  ) || null;
}

function validHandle(value) {
  return /^[A-Za-z0-9_-]{43}$/.test(String(value));
}

function recordRequiredAudit(audit, req, event) {
  if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
  try { return audit.record(req, event); }
  catch (cause) { throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause }); }
}

function removeSessionWithAudit(db, sid, expectedUserId, req, event, audit) {
  return db.transaction(() => {
    const row = db.prepare('SELECT sess FROM sessions WHERE sid=?').get(sid);
    if (!row || parseSession(row.sess)?.userId !== Number(expectedUserId)) return false;
    const removed = db.prepare('DELETE FROM sessions WHERE sid=?').run(sid);
    if (removed.changes !== 1) return false;
    recordRequiredAudit(audit, req, event);
    return true;
  }).immediate();
}

module.exports = function registerSessionApi({ app, db, auth, admin, audit }) {
  app.get('/api/sessions', auth, requireAccountOwner, (req, res) => {
    const userId = accountOwnerId(req);
    try {
      const sessions = db.transaction(() => {
        const rows = listUserSessions(db, userId, accountOwnerSessionId(req));
        recordRequiredAudit(audit, req, { action: 'auth.sessions.read', targetType: 'session', result: 'success' });
        return rows;
      }).immediate();
      res.set('Cache-Control', 'private, no-store').json({ sessions });
    } catch (error) {
      console.error('[DumpBox sessions] Inventory withheld:', String(error.message || error).slice(0, 160));
      res.status(503).set('Cache-Control', 'no-store').json({ error: 'Could not load sessions', code: 'AUDIT_UNAVAILABLE' });
    }
  });

  app.delete('/api/sessions/:id', auth, requireAccountOwner, (req, res) => {
    if (!validHandle(req.params.id)) {
      return res.status(400).set('Cache-Control', 'no-store').json({ error: 'Invalid session ID' });
    }

    const userId = accountOwnerId(req);
    const target = findUserSession(db, userId, req.params.id);
    if (!target) {
      return res.status(404).set('Cache-Control', 'no-store').json({ error: 'Session not found' });
    }

    if (target.sid === req.sessionID) {
      let removed;
      try {
        removed = removeSessionWithAudit(db, target.sid, userId, req, {
          action: 'auth.session.revoke', actorUserId: userId, targetType: 'session', targetId: req.params.id, result: 'success'
        }, audit);
      } catch (error) {
        console.error('[DumpBox sessions] Could not atomically revoke current session:', error.message);
        return res.status(error.status || 503).set('Cache-Control', 'no-store').json({
          error: 'Could not revoke session', code: error.code || 'SESSION_REVOKE_FAILED'
        });
      }
      if (!removed) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'Session not found' });
      return req.session.destroy(error => {
        // The database row and audit entry have already committed together.
        // The store callback repeats the delete to clear express-session state.
        if (error) console.error('[DumpBox sessions] Session store cleanup failed after revocation:', error.message);
        res.clearCookie('connect.sid');
        res.set('Cache-Control', 'no-store').json({ ok: true });
      });
    }

    let removed;
    try {
      removed = removeSessionWithAudit(db, target.sid, userId, req, {
        action: 'auth.session.revoke', actorUserId: userId, targetType: 'session', targetId: req.params.id, result: 'success'
      }, audit);
    } catch (error) {
      return res.status(error.status || 503).set('Cache-Control', 'no-store').json({
        error: 'Could not revoke session', code: error.code || 'SESSION_REVOKE_FAILED'
      });
    }
    if (!removed) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'Session not found' });
    res.set('Cache-Control', 'no-store').json({ ok: true });
  });

  app.get(['/api/admin/users/:userId/sessions', '/api/v1/admin/users/:userId/sessions'], admin, (req, res) => {
    const userId = Number(req.params.userId);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).set('Cache-Control', 'no-store').json({ error: 'Invalid user ID' });
    try {
      const sessions = db.transaction(() => {
        if (!db.prepare('SELECT id FROM users WHERE id=?').get(userId)) {
          throw Object.assign(new Error('User not found'), { status: 404 });
        }
        const rows = listUserSessions(db, userId, Number(req.session.user.id) === userId ? req.sessionID : null);
        recordRequiredAudit(audit, req, { action: 'admin.sessions.read', targetType: 'user', targetId: userId, result: 'success' });
        return rows;
      }).immediate();
      res.set('Cache-Control', 'no-store').json({ sessions });
    } catch (error) {
      const status = error.status || 503;
      console.error('[DumpBox sessions] Could not list administrator session inventory:', String(error.message || error).slice(0, 200));
      res.status(status).set('Cache-Control', 'no-store').json({ error: status === 404 ? 'User not found' : 'Could not list sessions',
        ...(error.code ? { code: error.code } : status === 503 ? { code: 'AUDIT_UNAVAILABLE' } : {}) });
    }
  });

  app.delete(['/api/admin/users/:userId/sessions/:id', '/api/v1/admin/users/:userId/sessions/:id'], admin, (req, res) => {
    const userId = Number(req.params.userId);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).set('Cache-Control', 'no-store').json({ error: 'Invalid user ID' });
    if (!validHandle(req.params.id)) return res.status(400).set('Cache-Control', 'no-store').json({ error: 'Invalid session ID' });
    const target = findUserSession(db, userId, req.params.id);
    if (!target) return res.status(404).set('Cache-Control', 'no-store').json({ error: 'Session not found' });
    const actorId = Number(req.session?.user?.id);

    const revoke = callback => {
      try {
        const removed = removeSessionWithAudit(db, target.sid, userId, req, {
          action: 'admin.session.revoke', actorUserId: actorId, targetType: 'session', targetId: req.params.id, result: 'success'
        }, audit);
        if (!removed) return callback(Object.assign(new Error('Session not found'), { status: 404 }));
      } catch (error) { return callback(error); }
      if (target.sid === req.sessionID) {
        return req.session.destroy(error => {
          if (error) console.error('[DumpBox sessions] Session store cleanup failed after admin revocation:', error.message);
          callback(null);
        });
      }
      callback(null);
    };
    revoke(error => {
      if (error) {
        const status = error.status || 503;
        return res.status(status).set('Cache-Control', 'no-store').json({ error: status === 404 ? 'Session not found' : 'Could not revoke session',
          ...(error.code ? { code: error.code } : status === 503 ? { code: 'SESSION_REVOKE_FAILED' } : {}) });
      }
      if (target.sid === req.sessionID) res.clearCookie('connect.sid');
      res.set('Cache-Control', 'no-store').json({ ok: true });
    });
  });
};

module.exports.sessionHandle = sessionHandle;
module.exports.setPasswordAndRevokeOtherSessions = setPasswordAndRevokeOtherSessions;
module.exports.revokeUserCredentials = revokeUserCredentials;
module.exports.revokeDeviceCredentials = revokeDeviceCredentials;
module.exports.listUserSessions = listUserSessions;
module.exports.findUserSession = findUserSession;
module.exports.validHandle = validHandle;
module.exports.removeSessionWithAudit = removeSessionWithAudit;
