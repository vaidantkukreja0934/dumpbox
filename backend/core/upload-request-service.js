'use strict';

const crypto = require('node:crypto');

function createUploadRequestService({ db, bcrypt, audit }) {
  const record = (req, action, id) => {
    if (typeof audit?.record !== 'function') {
      throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    }
    try { return audit.record(req, { action, targetType: 'upload_request', targetId: id, result: 'success' }); }
    catch (cause) { throw Object.assign(new Error('Security audit service is unavailable', { cause }), { status: 503, code: 'AUDIT_UNAVAILABLE' }); }
  };

  async function create({ req, userId, expiresInHours = 24, password = '' }) {
    const duration = Number(expiresInHours);
    if (!Number.isFinite(duration) || duration < 1 || duration > 720) {
      throw Object.assign(new Error('Expiry must be between 1 hour and 30 days'), { status: 400, code: 'INVALID_EXPIRY' });
    }
    if (typeof password !== 'string') password = '';
    if (password && (password.length < 8 || password.length > 200)) {
      throw Object.assign(new Error('Password must be 8–200 characters'), { status: 400, code: 'INVALID_PASSWORD' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + duration * 60 * 60 * 1000).toISOString();
    const passwordHash = password ? await bcrypt.hash(password, 12) : null;
    const id = db.transaction(() => {
      const inserted = db.prepare(`INSERT INTO upload_requests(token,user_id,created_at,expires_at,password_hash)
        VALUES(?,?,?,?,?)`).run(token, userId, createdAt, expiresAt, passwordHash);
      const requestId = Number(inserted.lastInsertRowid);
      record(req, 'upload_request.create', requestId);
      return requestId;
    }).immediate();
    return { id, token, createdAt, expiresAt, passwordRequired: !!passwordHash };
  }

  function revoke({ req, userId, id }) {
    const requestId = Number(id);
    if (!Number.isSafeInteger(requestId) || requestId < 1) {
      throw Object.assign(new Error('Invalid upload link ID'), { status: 400, code: 'INVALID_UPLOAD_REQUEST' });
    }
    return db.transaction(() => {
      const changed = db.prepare(`UPDATE upload_requests SET revoked_at=?
        WHERE id=? AND user_id=? AND revoked_at IS NULL`).run(new Date().toISOString(), requestId, userId);
      if (!changed.changes) return false;
      record(req, 'upload_request.revoke', requestId);
      return true;
    }).immediate();
  }

  return { create, revoke };
}

module.exports = { createUploadRequestService };
