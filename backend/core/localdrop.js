'use strict';

const crypto = require('node:crypto');

module.exports = function localdropDomain({ app, db, throttle, audit }) {
  const serverSettings = require('./server-settings');
  const getIceServers = require('./localdrop-ice').createIceServerProvider();
  const TTL_MS = 30 * 60 * 1000;
  const MAX_MESSAGES = 500;
  const MAX_SIGNAL_BYTES = 64 * 1024;
  const REQUEST_WINDOW_MS = 10 * 60 * 1000;
  const REQUEST_LIMITS = { poll: 1800, signal: 600 };
  let requestCount = 0;
  const recordAudit = (req, event) => {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('LocalDrop audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { return audit.record(req, event); }
    catch (cause) { throw Object.assign(new Error('LocalDrop audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause }); }
  };
  function transaction(work) {
    return db.transaction(work).immediate();
  }
  function consumeRequestBudget(token, endpoint, now) {
    const bucket = tokenHash(token);
    const limit = REQUEST_LIMITS[endpoint];
    const current = db.prepare('SELECT window_started_at,request_count FROM localdrop_rate_limits WHERE token_hash=? AND endpoint=?').get(bucket, endpoint);
    if (!current || now - current.window_started_at >= REQUEST_WINDOW_MS) {
      db.prepare(`INSERT INTO localdrop_rate_limits(token_hash,endpoint,window_started_at,request_count)
        VALUES(?,?,?,1) ON CONFLICT(token_hash,endpoint) DO UPDATE SET
        window_started_at=excluded.window_started_at,request_count=1`).run(bucket, endpoint, now);
      return { allowed: true };
    }
    if (current.request_count >= limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.window_started_at + REQUEST_WINDOW_MS - now) / 1000)) };
    }
    db.prepare('UPDATE localdrop_rate_limits SET request_count=request_count+1 WHERE token_hash=? AND endpoint=?')
      .run(bucket, endpoint);
    if (++requestCount % 128 === 0) {
      db.prepare('DELETE FROM localdrop_rate_limits WHERE window_started_at<=?').run(now - REQUEST_WINDOW_MS);
    }
    return { allowed: true };
  }
  function peerAuthAttempt(req, res) {
    if (!throttle) {
      res.status(503).json({ error: 'LocalDrop protection is unavailable' });
      return null;
    }
    const state = throttle.check(`localdrop-session:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
    if (state.blocked) {
      res.set('Retry-After', String(state.retryAfterSeconds));
      res.status(429).json({ error: 'Too many invalid LocalDrop session requests' });
      return null;
    }
    return state;
  }
  const enabled = (req, res, next) => serverSettings.get().localDropEnabled
    ? next() : res.status(503).json({ error: 'LocalDrop is disabled by the server administrator' });
  function limit(req, res, next) {
    if (!throttle) return res.status(503).json({ error: 'LocalDrop protection is unavailable' });
    const state = throttle.check(`localdrop:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
    if (state.blocked) {
      res.set('Retry-After', String(state.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many LocalDrop room requests' });
    }
    throttle.recordFailure(state.bucket); // Request budget for room-code creation/join, not failed-password accounting.
    next();
  }

  const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
  const issueToken = () => crypto.randomBytes(32).toString('base64url');
  const validPeerId = value => typeof value === 'string' && value.length >= 1 && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value);
  function validSignalData(type, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (type === 'offer' || type === 'answer') {
      return data.type === type && typeof data.sdp === 'string' && data.sdp.length > 0 &&
        Buffer.byteLength(data.sdp, 'utf8') <= MAX_SIGNAL_BYTES;
    }
    return typeof data.candidate === 'string' && data.candidate.length <= 8192 &&
      (data.candidate === '' || data.candidate.startsWith('candidate:')) &&
      (data.sdpMid == null || (typeof data.sdpMid === 'string' && data.sdpMid.length <= 256)) &&
      (data.sdpMLineIndex == null || (Number.isInteger(data.sdpMLineIndex) && data.sdpMLineIndex >= 0 && data.sdpMLineIndex <= 65535)) &&
      (data.usernameFragment == null || (typeof data.usernameFragment === 'string' && data.usernameFragment.length <= 256));
  }
  const peerToken = req => {
    const value = String(req.get('Authorization') || '').match(/^LocalDrop ([A-Za-z0-9_-]{43})$/)?.[1];
    return value || null;
  };
  function cleanExpired() {
    const now = Date.now();
    transaction(() => {
      const expired = db.prepare('SELECT code,audit_ref FROM localdrop_rooms WHERE expires_at<=?').all(now);
      const remove = db.prepare('DELETE FROM localdrop_rooms WHERE code=? AND expires_at<=?');
      for (const room of expired) {
        if (remove.run(room.code, now).changes) {
          recordAudit(null, { action: 'localdrop.expire', targetType: 'localdrop_room', targetId: room.audit_ref, result: 'success' });
        }
      }
    });
  }
  function codeExists(code) {
    return !!db.prepare('SELECT 1 FROM localdrop_rooms WHERE code=?').get(code);
  }
  function localCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code;
    do { code = Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join(''); }
    while (codeExists(code));
    return code;
  }
  function authorizedRoom(req, code, peerId) {
    const token = peerToken(req);
    if (!token) return null;
    const now = Date.now();
    const room = db.prepare('SELECT * FROM localdrop_rooms WHERE code=? AND expires_at>?').get(code, now);
    if (!room) {
      const expired = db.prepare('SELECT audit_ref FROM localdrop_rooms WHERE code=? AND expires_at<=?').get(code, now);
      if (expired) transaction(() => {
        if (db.prepare('DELETE FROM localdrop_rooms WHERE code=? AND expires_at<=?').run(code, now).changes) {
          recordAudit(req, { action: 'localdrop.expire', targetType: 'localdrop_room', targetId: expired.audit_ref, result: 'success' });
        }
      });
      return null;
    }
    const hash = tokenHash(token);
    const sameHash = candidate => typeof candidate === 'string' && /^[a-f0-9]{64}$/i.test(candidate) &&
      crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(candidate, 'hex'));
    if (room.host_peer_id === peerId && sameHash(room.host_token_hash)) {
      return { room, peerId, other: room.guest_peer_id };
    }
    if (room.guest_peer_id === peerId && sameHash(room.guest_token_hash)) {
      return { room, peerId, other: room.host_peer_id };
    }
    return null;
  }
  function touch(code, now = Date.now()) {
    db.prepare('UPDATE localdrop_rooms SET last_activity=?,expires_at=? WHERE code=?').run(now, now + TTL_MS, code);
  }
  function enqueueMessage(code, recipient, sender, type, data, now = Date.now()) {
    const json = data == null ? null : JSON.stringify(data);
    db.prepare(`INSERT INTO localdrop_messages(room_code,recipient_peer_id,sender_peer_id,message_type,data_json,created_at)
      VALUES(?,?,?,?,?,?)`).run(code, recipient, sender, type, json, now);
    db.prepare(`DELETE FROM localdrop_messages WHERE room_code=? AND id NOT IN
      (SELECT id FROM localdrop_messages WHERE room_code=? ORDER BY id DESC LIMIT ?)`)
      .run(code, code, MAX_MESSAGES);
  }

  app.get(['/api/local/config', '/api/v1/local/config'], enabled, (req, res) => {
    if (!throttle) return res.status(503).json({ error: 'LocalDrop protection is unavailable' });
    const state = throttle.check(`localdrop-config:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
    if (state.blocked) {
      res.set('Retry-After', String(state.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many LocalDrop configuration requests' });
    }
    throttle.recordFailure(state.bucket);
    res.set('Cache-Control', 'no-store').json(getIceServers());
  });

  app.post(['/api/local/create', '/api/v1/local/create'], enabled, limit, (req, res) => {
    try { cleanExpired(); } catch (error) { return res.status(503).json({ error: 'LocalDrop is temporarily unavailable', ...(error.code ? { code: error.code } : {}) }); }
    const peerId = req.body?.peerId;
    if (!validPeerId(peerId)) return res.status(400).json({ error: 'Peer ID must be 1–100 printable characters' });
    const code = localCode();
    const token = issueToken();
    const now = Date.now();
    try {
      const auditRef = crypto.randomUUID();
      transaction(() => {
        db.prepare(`INSERT INTO localdrop_rooms(code,host_peer_id,host_token_hash,created_at,last_activity,expires_at,audit_ref)
          VALUES(?,?,?,?,?,?,?)`).run(code, peerId, tokenHash(token), now, now, now + TTL_MS, auditRef);
        recordAudit(req, { action: 'localdrop.create', targetType: 'localdrop_room', targetId: auditRef, result: 'success' });
      });
    } catch (error) {
      return res.status(503).json({ error: 'Could not create a LocalDrop room', ...(error.code ? { code: error.code } : {}) });
    }
    res.set('Cache-Control', 'no-store').json({ ok: true, code, role: 'host', peerId, peerToken: token });
  });

  app.post(['/api/local/join', '/api/v1/local/join'], enabled, limit, (req, res) => {
    try { cleanExpired(); } catch (error) { return res.status(503).json({ error: 'LocalDrop is temporarily unavailable', ...(error.code ? { code: error.code } : {}) }); }
    const code = String(req.body?.code || '').toUpperCase();
    const peerId = req.body?.peerId;
    if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code) || !validPeerId(peerId)) return res.status(400).json({ error: 'Valid room code and peer ID required' });
    const token = issueToken();
    const now = Date.now();
    let room;
    let joined;
    try {
      joined = transaction(() => {
        const result = db.prepare(`UPDATE localdrop_rooms SET guest_peer_id=?,guest_token_hash=?,last_activity=?,expires_at=?
          WHERE code=? AND expires_at>? AND guest_peer_id IS NULL AND host_peer_id<>?`).run(peerId, tokenHash(token), now, now + TTL_MS, code, now, peerId);
        if (result.changes !== 1) return result;
        room = db.prepare('SELECT host_peer_id,audit_ref FROM localdrop_rooms WHERE code=?').get(code);
        // Peer IDs are client supplied and can be reused. Remove all queued
        // signaling from the previous guest session before this session starts.
        db.prepare('DELETE FROM localdrop_messages WHERE room_code=?').run(code);
        enqueueMessage(code, room.host_peer_id, peerId, 'peer-joined', null, now);
        recordAudit(req, { action: 'localdrop.join', targetType: 'localdrop_room', targetId: room.audit_ref, result: 'success' });
        return result;
      });
    } catch (error) {
      return res.status(503).json({ error: 'Could not join the LocalDrop room', ...(error.code ? { code: error.code } : {}) });
    }
    if (joined.changes !== 1) {
      const known = db.prepare('SELECT audit_ref FROM localdrop_rooms WHERE code=?').get(code);
      recordAudit(req, { action: 'localdrop.join', targetType: 'localdrop_room', targetId: known?.audit_ref ?? null, result: 'failure' });
      return res.status(404).json({ error: 'Room not found or expired, or already has two devices' });
    }
    res.set('Cache-Control', 'no-store').json({ ok: true, code, role: 'guest', peerId, hostPeerId: room.host_peer_id, peerToken: token });
  });

  app.post(['/api/local/signal', '/api/v1/local/signal'], enabled, (req, res) => {
    const authAttempt = peerAuthAttempt(req, res);
    if (!authAttempt) return;
    const { code: rawCode, peerId, to, type, data } = req.body || {};
    const code = String(rawCode || '').toUpperCase();
    const participant = authorizedRoom(req, code, String(peerId || ''));
    if (!participant) {
      throttle.recordFailure(authAttempt.bucket);
      const known = db.prepare('SELECT audit_ref FROM localdrop_rooms WHERE code=?').get(code);
      recordAudit(req, { action: 'localdrop.signal', targetType: 'localdrop_room', targetId: known?.audit_ref ?? null, result: 'failure' });
      return res.status(403).json({ error: 'Invalid or expired LocalDrop session' });
    }
    throttle.recordSuccess(authAttempt.bucket);
    if (typeof type !== 'string' || !/^(offer|answer|ice)$/.test(type) ||
        typeof to !== 'string' || to !== participant.other || !validSignalData(type, data) ||
        Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_SIGNAL_BYTES) {
      return res.status(400).json({ error: 'Invalid signalling payload' });
    }
    const now = Date.now();
    let authorizationChanged = false;
    let budget;
    try {
      transaction(() => {
        const current = authorizedRoom(req, code, participant.peerId);
        if (!current || current.other !== to) {
          authorizationChanged = true;
          return;
        }
        budget = consumeRequestBudget(peerToken(req), 'signal', now);
        if (!budget.allowed) return;
        enqueueMessage(code, to, participant.peerId, type, data, now);
        touch(code, now);
        recordAudit(req, { action: 'localdrop.signal', targetType: 'localdrop_room', targetId: current.room.audit_ref, result: 'success' });
      });
    } catch (error) {
      return res.status(503).json({ error: 'Could not queue LocalDrop signalling data', ...(error.code ? { code: error.code } : {}) });
    }
    if (authorizationChanged) {
      throttle.recordFailure(authAttempt.bucket);
      recordAudit(req, { action: 'localdrop.signal', targetType: 'localdrop_room', targetId: participant.room.audit_ref, result: 'failure' });
      return res.status(403).json({ error: 'Invalid or expired LocalDrop session' });
    }
    if (!budget.allowed) {
      res.set('Retry-After', String(budget.retryAfterSeconds));
      return res.status(429).json({ error: 'LocalDrop signalling rate limit exceeded' });
    }
    res.json({ ok: true });
  });

  app.get(['/api/local/poll', '/api/v1/local/poll'], enabled, (req, res) => {
    const authAttempt = peerAuthAttempt(req, res);
    if (!authAttempt) return;
    const code = String(req.query.code || '').toUpperCase();
    const peerId = String(req.query.peerId || '');
    const since = Number(req.query.since || 0);
    if (!Number.isSafeInteger(since) || since < 0) return res.status(400).json({ error: 'Invalid message cursor' });
    const participant = authorizedRoom(req, code, peerId);
    if (!participant) {
      throttle.recordFailure(authAttempt.bucket);
      const known = db.prepare('SELECT audit_ref FROM localdrop_rooms WHERE code=?').get(code);
      recordAudit(req, { action: 'localdrop.poll', targetType: 'localdrop_room', targetId: known?.audit_ref ?? null, result: 'failure' });
      return res.status(403).json({ error: 'Invalid or expired LocalDrop session' });
    }
    throttle.recordSuccess(authAttempt.bucket);
    let result;
    try {
      result = transaction(() => {
        const current = authorizedRoom(req, code, peerId);
        if (!current) return null;
        const budget = consumeRequestBudget(peerToken(req), 'poll', Date.now());
        if (!budget.allowed) return { rateLimited: true, retryAfterSeconds: budget.retryAfterSeconds };
        const rows = db.prepare(`SELECT id,sender_peer_id AS peerId,message_type AS type,data_json
          FROM localdrop_messages WHERE room_code=? AND recipient_peer_id=? AND id>? ORDER BY id LIMIT 100`)
          .all(code, peerId, since);
        const next = rows.length
          ? rows[rows.length - 1].id
          : db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM localdrop_messages WHERE room_code=?').get(code).id;
        touch(code);
        return { rows, next, auditRef: current.room.audit_ref, rateLimited: false };
      });
    } catch (error) {
      return res.status(503).json({ error: 'LocalDrop polling is temporarily unavailable', ...(error.code ? { code: error.code } : {}) });
    }
    if (!result) {
      throttle.recordFailure(authAttempt.bucket);
      const known = db.prepare('SELECT audit_ref FROM localdrop_rooms WHERE code=?').get(code);
      recordAudit(req, { action: 'localdrop.poll', targetType: 'localdrop_room', targetId: known?.audit_ref ?? null, result: 'failure' });
      return res.status(403).json({ error: 'Invalid or expired LocalDrop session' });
    }
    if (result.rateLimited) {
      res.set('Retry-After', String(result.retryAfterSeconds));
      return res.status(429).json({ error: 'LocalDrop polling rate limit exceeded' });
    }
    const { rows, next } = result;
    res.set('Cache-Control', 'no-store').json({ messages: rows.map(row => ({ ...row, data: row.data_json == null ? null : JSON.parse(row.data_json), data_json: undefined })), next });
  });

  app.post(['/api/local/leave', '/api/v1/local/leave'], enabled, (req, res) => {
    const authAttempt = peerAuthAttempt(req, res);
    if (!authAttempt) return;
    const code = String(req.body?.code || '').toUpperCase();
    const peerId = String(req.body?.peerId || '');
    const participant = authorizedRoom(req, code, peerId);
    if (!participant) {
      throttle.recordFailure(authAttempt.bucket);
      return res.json({ ok: true });
    }
    throttle.recordSuccess(authAttempt.bucket);
    const now = Date.now();
    let left = false;
    try {
      transaction(() => {
        const current = authorizedRoom(req, code, peerId);
        if (!current) return;
        left = true;
        if (current.peerId === current.room.host_peer_id) {
          db.prepare('DELETE FROM localdrop_rooms WHERE code=?').run(code);
        } else {
          // Discard both inbound and outbound queued signaling before making
          // this peer ID available to a new guest session.
          db.prepare('DELETE FROM localdrop_messages WHERE room_code=?').run(code);
          enqueueMessage(code, current.room.host_peer_id, peerId, 'peer-left', null, now);
          db.prepare('UPDATE localdrop_rooms SET guest_peer_id=NULL,guest_token_hash=NULL,last_activity=?,expires_at=? WHERE code=?')
            .run(now, now + TTL_MS, code);
        }
        recordAudit(req, { action: 'localdrop.leave', targetType: 'localdrop_room', targetId: current.room.audit_ref, result: 'success' });
      });
    } catch (error) {
      return res.status(503).json({ error: 'Could not close the LocalDrop session', ...(error.code ? { code: error.code } : {}) });
    }
    if (!left) {
      throttle.recordFailure(authAttempt.bucket);
      return res.json({ ok: true });
    }
    res.json({ ok: true });
  });
};
