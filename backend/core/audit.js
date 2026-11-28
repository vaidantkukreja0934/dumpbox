'use strict';

const crypto = require('node:crypto');

function createAudit(db) {
  const insert = db.prepare(`INSERT INTO audit_events
    (actor_user_id,action,target_type,target_id,result,request_ip,request_id,created_at,actor_label)
    VALUES(?,?,?,?,?,?,?,?,?)`);

  function record(req, event) {
    const action = String(event.action || 'unknown').slice(0, 100);
    const targetType = event.targetType == null ? null : String(event.targetType).slice(0, 80);
    const targetId = event.targetId == null ? null : String(event.targetId).slice(0, 160);
    // The schema intentionally has a small, stable outcome vocabulary. Unknown
    // outcomes (including unsupported/denied) must never be misreported as a
    // successful operation.
    const result = event.result == null || event.result === 'success' ? 'success' : 'failure';
    const actorId = Number(event.actorUserId ?? req?.authPrincipal?.user?.id ?? req?.session?.user?.id);
    const actor = Number.isSafeInteger(actorId) && actorId > 0 ? actorId : null;
    const actorLabel = String(event.actorLabel || '').slice(0, 120) || null;
    // Background/system events have no HTTP request. Label them so actors are
    // never anonymous: default to "system" unless the caller supplied a label.
    const fallbackLabel = !req && !actorLabel ? 'system' : actorLabel;
    const ip = String(req?.ip || req?.socket?.remoteAddress || '').slice(0, 160) || null;
    const requestId = String(req?.requestId || '').slice(0, 80) || null;
    insert.run(actor, action, targetType, targetId, result, ip, requestId, new Date().toISOString(), fallbackLabel);
  }

  function list({ beforeId = null, limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    if (beforeId != null) {
      return db.prepare(`SELECT id,actor_user_id AS actorId,action,target_type AS targetType,
        target_id AS targetId,result,request_ip AS requestIp,request_id AS requestId,created_at AS createdAt,
        actor_label AS actorLabel
        FROM audit_events WHERE id < ? ORDER BY id DESC LIMIT ?`).all(Number(beforeId), safeLimit);
    }
    return db.prepare(`SELECT id,actor_user_id AS actorId,action,target_type AS targetType,
      target_id AS targetId,result,request_ip AS requestIp,request_id AS requestId,created_at AS createdAt,
      actor_label AS actorLabel
      FROM audit_events ORDER BY id DESC LIMIT ?`).all(safeLimit);
  }

  return { record, list };
}

function assignRequestId(req, res, next) {
  req.requestId = crypto.randomUUID();
  res.set('X-Request-Id', req.requestId);
  next();
}

module.exports = { createAudit, assignRequestId };
