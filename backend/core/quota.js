'use strict';

const { randomUUID } = require('node:crypto');

function assertUserQuota(db, userId, additionalBytes) {
  const extra = Number(additionalBytes);
  if (!Number.isSafeInteger(extra) || extra < 0) {
    throw Object.assign(new Error('Invalid storage amount'), { status: 400 });
  }
  const row = db.prepare(`
    SELECT u.quota_bytes,
      COALESCE(SUM(CASE WHEN f.trashed_at IS NULL THEN f.size ELSE 0 END), 0) AS managed_used_bytes,
      COALESCE((SELECT SUM(p.size) FROM storage_provider_usage p WHERE p.user_id=u.id), 0) AS provider_used_bytes,
      COALESCE((SELECT SUM(r.bytes) FROM quota_reservations r
        WHERE r.user_id=u.id AND r.expires_at>?), 0) AS reserved_bytes
    FROM users u
    LEFT JOIN files f ON f.user_id=u.id
    WHERE u.id=? AND u.enabled=1
    GROUP BY u.id
  `).get(Date.now(), userId);
  if (!row) throw Object.assign(new Error('User not found'), { status: 404 });
  const usedBytes = Number(row.managed_used_bytes) + Number(row.provider_used_bytes);
  const quotaBytes = Number(row.quota_bytes);
  const reservedBytes = Number(row.reserved_bytes);
  if (extra > quotaBytes - usedBytes - reservedBytes) {
    throw Object.assign(new Error('Storage quota exceeded'), {
      status: 413, usedBytes, quotaBytes, reservedBytes,
      remainingBytes: Math.max(0, quotaBytes - usedBytes - reservedBytes)
    });
  }
  return {
    usedBytes,
    providerUsedBytes: Number(row.provider_used_bytes),
    reservedBytes: Number(row.reserved_bytes),
    quotaBytes: Number(row.quota_bytes)
  };
}

function reserveUserQuota(db, userId, bytes, { operation = 'upload', ttlMs = 30 * 60 * 1000, now = Date.now(), id = randomUUID() } = {}) {
  const amount = Number(bytes);
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw Object.assign(new Error('Invalid storage reservation'), { status: 400 });
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 24 * 60 * 60 * 1000) {
    throw new TypeError('Quota reservation lifetime must be between 1 second and 24 hours');
  }
  const reserve = db.transaction(() => {
    db.prepare('DELETE FROM quota_reservations WHERE expires_at<=?').run(now);
    assertUserQuota(db, userId, amount);
    db.prepare(`INSERT INTO quota_reservations(id,user_id,operation,bytes,created_at,expires_at)
      VALUES(?,?,?,?,?,?)`).run(id, userId, String(operation).slice(0, 64), amount, now, now + ttlMs);
    return { id, userId, bytes: amount, expiresAt: now + ttlMs };
  });
  return reserve.immediate();
}

// Call only from the same transaction that records the completed operation.
// If the callback fails, SQLite rolls the reservation deletion back as well.
function consumeQuotaReservation(db, reservationId, userId, callback, now = Date.now()) {
  const row = db.prepare(`SELECT id FROM quota_reservations
    WHERE id=? AND user_id=? AND expires_at>?`).get(reservationId, userId, now);
  if (!row) throw Object.assign(new Error('Storage reservation expired or unavailable'), { status: 409 });
  db.prepare('DELETE FROM quota_reservations WHERE id=? AND user_id=?').run(reservationId, userId);
  return callback();
}

function releaseQuotaReservation(db, reservationId, userId) {
  return db.prepare('DELETE FROM quota_reservations WHERE id=? AND user_id=?').run(reservationId, userId).changes === 1;
}

function createUploadQuotaMiddleware(db, { userId, operation = 'upload', maxBodyBytes, ttlMs = 2 * 60 * 60 * 1000, errorBody = message => ({ error: message }) } = {}) {
  if (typeof userId !== 'function') throw new TypeError('Upload quota middleware needs a user ID resolver');
  const replyError = (res, status, message) => res.status(status).json(errorBody(status, message));
  return (req, res, next) => {
    const contentLength = req.get('content-length');
    if (contentLength === undefined) return next(); // Chunked callers retain the serialized commit-time check.
    if (!/^[0-9]+$/.test(contentLength)) return replyError(res, 400, 'Invalid Content-Length');
    const bytes = Number(contentLength);
    if (!Number.isSafeInteger(bytes)) return replyError(res, 413, 'Upload request is too large');
    if (Number.isSafeInteger(maxBodyBytes) && bytes > maxBodyBytes) return replyError(res, 413, 'Upload request is too large');
    if (bytes < 1) return next();
    const ownerId = Number(userId(req));
    if (!Number.isSafeInteger(ownerId) || ownerId < 1) return replyError(res, 401, 'Login required');
    try {
      const reservation = reserveUserQuota(db, ownerId, bytes, { operation, ttlMs });
      req.dumpboxQuotaReservation = reservation;
      const release = () => {
        if (req.dumpboxQuotaReservationConsumed || req.dumpboxQuotaReservationReleased) return;
        req.dumpboxQuotaReservationReleased = true;
        try { releaseQuotaReservation(db, reservation.id, ownerId); }
        catch (error) { console.error('[DumpBox quota] Could not release upload reservation:', error.message); }
      };
      req.once('aborted', release);
      res.once('finish', release);
      next();
    } catch (error) {
      const status = error.status || 500;
      const body = errorBody(status, error.status ? error.message : 'Could not reserve upload quota');
      if (status === 413 && error.quotaBytes !== undefined) {
        const details = body && typeof body.error === 'object' ? body.error : body;
        details.usedBytes = error.usedBytes;
        details.quotaBytes = error.quotaBytes;
        details.reservedBytes = error.reservedBytes;
        details.remainingBytes = error.remainingBytes;
      }
      res.status(status).json(body);
    }
  };
}

module.exports = { assertUserQuota, reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation, createUploadQuotaMiddleware };
