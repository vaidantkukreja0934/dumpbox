'use strict';

/**
 * Universal Drop shared receiving model.
 *
 * The same service is used by the authenticated owner API (backend/server.js)
 * and by the isolated public receiver process (backend/universal-drop-receiver.js).
 * It owns token handling, session validation, quarantine rows and the explicit
 * accept/reject operations. It exposes no route or filesystem listing.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { cleanFolderPath, ensureFolderTree, uniqueStoredName } = require('./db');
const { assertUserQuota, releaseQuotaReservation } = require('./quota');
const { commitUploadedFiles } = require('./file-upload');
const { createManagedFileStore } = require('./managed-file-store');

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const STAGED_PATTERN = /^\.dumpbox-upload-pending-\d+-[a-f0-9]{32}$/;
const MAX_NAME_BYTES = 180;
const PENDING_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.heic': 'image/heic', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
};

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/** Never used as a filesystem path: the receiver only keeps this as display metadata. */
function safeOriginalName(value) {
  let name = String(value == null ? '' : value)
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  if (!name) name = 'file';
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) {
    const ext = path.extname(name);
    name = `${Buffer.from(name, 'utf8').subarray(0, MAX_NAME_BYTES - Buffer.byteLength(ext, 'utf8')).toString('utf8')}${ext}`;
    name = name.replace(/[\x00-\x1f\x7f]/g, '').trim() || 'file';
  }
  return name;
}

function mimeForName(name) {
  return MIME_BY_EXT[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

function createUniversalDropService({ db, activeRoot, secret, managedFiles = createManagedFileStore({ activeRoot }), now = () => Date.now() }) {
  if (!db || !activeRoot || typeof secret !== 'string' || secret.length < 16) throw new TypeError('Universal Drop service needs a database, storage root and secret');

  // Stage B6: derive a dedicated link-sealing key with HKDF and bind the
  // ciphertext to the token hash. The legacy v1 key is kept only to read
  // rows created before this change; new rows use v2 with AAD.
  const legacySealKey = crypto.createHmac('sha256', secret).update('dumpbox-universal-drop-link-v1').digest();
  const sealKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret)), 'dumpbox-universal-drop-link-v2', 'seal', 32));
  const tokenHash = token => crypto.createHash('sha256').update(String(token)).digest('hex');

  function sealToken(token) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', sealKey, iv);
    cipher.setAAD(Buffer.from(tokenHash(token), 'utf8'));
    const payload = Buffer.concat([cipher.update(String(token), 'utf8'), cipher.final()]);
    return ['v2', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), payload.toString('base64url')].join('.');
  }

  function openToken(sealed, expectedHash = null) {
    try {
      const [version, iv, tag, payload] = String(sealed).split('.');
      if (!['v1', 'v2'].includes(version) || !iv || !tag || !payload) return null;
      const decipher = crypto.createDecipheriv('aes-256-gcm', version === 'v2' ? sealKey : legacySealKey, Buffer.from(iv, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      if (version === 'v2' && expectedHash) decipher.setAAD(Buffer.from(String(expectedHash), 'utf8'));
      const token = Buffer.concat([decipher.update(Buffer.from(payload, 'base64url')), decipher.final()]).toString('utf8');
      // A sealed blob copied into another session's row must not reveal that
      // session's link. Legitimate rows always store the matching hash.
      if (expectedHash && tokenHash(token) !== String(expectedHash)) return null;
      return token;
    } catch { return null; }
  }


  const sessionRow = (userId, id) => db.prepare('SELECT * FROM universal_drop_sessions WHERE id=? AND user_id=?').get(id, userId);
  // Terminal links (expired or revoked) are not owner-visible at all; both
  // states remain distinct internally via their respective timestamps. A
  // closed one-time link stays visible as prior, still-correct behaviour.
  const visibleSessionRow = (userId, id, at = now()) => db.prepare(`SELECT * FROM universal_drop_sessions
    WHERE id=? AND user_id=? AND revoked_at IS NULL AND (expires_at>? OR closed_at IS NOT NULL)`)
    .get(id, userId, new Date(at).toISOString());
  const fileRow = (userId, sessionId, id) => db.prepare(`SELECT f.* FROM universal_drop_files f JOIN universal_drop_sessions s ON s.id=f.session_id
    WHERE f.id=? AND f.session_id=? AND s.user_id=?`).get(id, sessionId, userId);

  function statusOf(row, at = now()) {
    if (row.revoked_at) return 'revoked';
    if (row.closed_at) return 'closed';
    if (Date.parse(row.expires_at) <= at) return 'expired';
    return 'active';
  }

  function sessionView(row, { includeLink = false, at = now() } = {}) {
    const status = statusOf(row, at);
    const pending = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes FROM universal_drop_files
      WHERE session_id=? AND status='pending'`).get(row.id);
    return {
      id: row.id,
      label: row.label || null,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at || null,
      closedAt: row.closed_at || null,
      allowMultiple: !!row.allow_multiple,
      maxFileBytes: row.max_file_bytes,
      maxTotalBytes: row.max_total_bytes,
      receivedBytes: row.received_bytes,
      receivedCount: row.received_count,
      pendingCount: Number(pending.count || 0),
      pendingBytes: Number(pending.bytes || 0),
      status,
      token: includeLink && status === 'active' ? openToken(row.token_sealed, row.token_hash) : null
    };
  }

  function publicInfo(row) {
    const pending = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes FROM universal_drop_files
      WHERE session_id=? AND status='pending'`).get(row.id);
    return {
      ok: true,
      label: row.label || null,
      expiresAt: row.expires_at,
      allowMultiple: !!row.allow_multiple,
      maxFileBytes: row.max_file_bytes,
      maxTotalBytes: row.max_total_bytes,
      remainingBytes: Math.max(0, row.max_total_bytes - row.received_bytes),
      pendingCount: Number(pending.count || 0),
      pendingBytes: Number(pending.bytes || 0),
      owner: null
    };
  }

  function createSession({ userId, label, expiresInHours = 24, allowMultiple = true, maxFileBytes, maxTotalBytes }) {
    const ownerId = Number(userId);
    if (!Number.isSafeInteger(ownerId) || ownerId < 1) throw fail(401, 'Account is unavailable');
    const hours = Number(expiresInHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) throw fail(400, 'Expiration must be between 1 and 720 hours');
    const fileCap = Number(maxFileBytes);
    const totalCap = Number(maxTotalBytes);
    if (!Number.isSafeInteger(fileCap) || fileCap < 1 || !Number.isSafeInteger(totalCap) || totalCap < fileCap) {
      throw fail(400, 'Invalid transfer size limits');
    }
    const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
    const createdAt = new Date(now()).toISOString();
    const expiresAt = new Date(now() + hours * 60 * 60 * 1000).toISOString();
    const text = String(label == null ? '' : label).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || null;
    const info = db.prepare(`INSERT INTO universal_drop_sessions
      (user_id,token_hash,token_sealed,label,created_at,expires_at,allow_multiple,max_file_bytes,max_total_bytes)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(ownerId, tokenHash(token), sealToken(token), text, createdAt, expiresAt,
      allowMultiple ? 1 : 0, fileCap, totalCap);
    const row = sessionRow(ownerId, Number(info.lastInsertRowid));
    return { token, session: sessionView(row, { includeLink: true }) };
  }

  function listSessions(userId, { limit = 50, offset = 0, at = now() } = {}) {
    const ownerId = Number(userId);
    const take = Math.max(1, Math.min(100, Number(limit) || 50));
    const skip = Math.max(0, Math.min(10000, Number(offset) || 0));
    // Terminal links (expired or revoked) are filtered server-side: they stop
    // being owner-visible on refresh, sign-out and restart without any manual
    // cleanup click. Closed one-time links stay visible as before.
    const rows = db.prepare(`SELECT * FROM universal_drop_sessions WHERE user_id=?
      AND revoked_at IS NULL AND (expires_at>? OR closed_at IS NOT NULL)
      ORDER BY id DESC LIMIT ? OFFSET ?`).all(ownerId, new Date(at).toISOString(), take, skip);
    return rows.map(row => sessionView(row, { includeLink: true, at }));
  }

  function getSession(userId, id, { at = now() } = {}) {
    const row = visibleSessionRow(Number(userId), Number(id), at);
    if (!row) return null;
    const files = db.prepare(`SELECT id,original_name,size,mime,sender_name,status,file_id,created_at,decided_at
      FROM universal_drop_files WHERE session_id=? ORDER BY id DESC LIMIT 500`).all(row.id);
    return {
      session: sessionView(row, { includeLink: true, at }),
      files: files.map(file => ({
        id: file.id,
        name: file.original_name,
        size: file.size,
        mime: file.mime,
        senderName: file.sender_name || null,
        status: file.status,
        fileId: file.file_id || null,
        createdAt: file.created_at,
        decidedAt: file.decided_at || null
      }))
    };
  }

  function requireOwnSession(userId, id) {
    // Owner mutations obey the same visibility rule as the list/detail APIs:
    // an expired-but-not-yet-swept link cannot be accepted/rejected/revoked.
    const row = visibleSessionRow(Number(userId), Number(id));
    if (!row) throw fail(404, 'Receiving session not found');
    return row;
  }

  function requirePendingFile(userId, sessionId, fileId) {
    const row = fileRow(Number(userId), Number(sessionId), Number(fileId));
    if (!row) throw fail(404, 'Incoming file not found');
    if (row.status !== 'pending') throw fail(409, 'This transfer has already been handled');
    return row;
  }

  function unlinkStaged(row) {
    try { fs.unlinkSync(managedFiles.resolve(row.staged_name, 'active')); }
    catch (error) { if (error.code !== 'ENOENT') console.error('[DumpBox Universal Drop] Could not remove quarantined file:', error.message); }
  }

  function markRejected(userId, sessionId, fileId) {
    const info = db.prepare(`UPDATE universal_drop_files SET status='rejected', decided_at=?
      WHERE id=? AND session_id=? AND user_id=? AND status='pending'`).run(new Date(now()).toISOString(), Number(fileId), Number(sessionId), Number(userId));
    return info.changes > 0;
  }

  function rejectFile({ userId, sessionId, fileId }) {
    requireOwnSession(userId, sessionId); // terminal links cannot be acted on by direct API
    const row = requirePendingFile(userId, sessionId, fileId);
    if (!markRejected(userId, sessionId, fileId)) throw fail(409, 'This transfer has already been handled');
    unlinkStaged(row);
    return { ok: true };
  }

  function rejectAll({ userId, sessionId }) {
    const session = requireOwnSession(userId, sessionId);
    const rows = db.prepare(`SELECT * FROM universal_drop_files WHERE session_id=? AND user_id=? AND status='pending'`).all(session.id, Number(userId));
    const decidedAt = new Date(now()).toISOString();
    const update = db.prepare(`UPDATE universal_drop_files SET status='rejected', decided_at=? WHERE id=? AND status='pending'`);
    db.transaction(() => { for (const row of rows) update.run(decidedAt, row.id); }).immediate();
    for (const row of rows) unlinkStaged(row);
    return { rejected: rows.length };
  }

  function revokeSession({ userId, sessionId }) {
    const row = requireOwnSession(userId, sessionId);
    if (!row.revoked_at) {
      db.prepare('UPDATE universal_drop_sessions SET revoked_at=? WHERE id=? AND user_id=?')
        .run(new Date(now()).toISOString(), row.id, Number(userId));
    }
    const pending = db.prepare(`SELECT * FROM universal_drop_files WHERE session_id=? AND status='pending'`).all(row.id);
    const decidedAt = new Date(now()).toISOString();
    const update = db.prepare(`UPDATE universal_drop_files SET status='rejected', decided_at=? WHERE id=? AND status='pending'`);
    db.transaction(() => {
      for (const file of pending) update.run(decidedAt, file.id);
      db.prepare('DELETE FROM quota_reservations WHERE operation=?').run(`universal_drop_upload:${row.id}`);
    }).immediate();
    for (const file of pending) unlinkStaged(file);
    return { ok: true, rejected: pending.length };
  }

  function uniqueDisplayName(userId, folder, wanted) {
    const exists = db.prepare('SELECT 1 FROM files WHERE user_id=? AND folder=? AND original_name=?');
    if (!exists.get(Number(userId), folder, wanted)) return wanted;
    const ext = path.extname(wanted);
    const base = ext ? wanted.slice(0, -ext.length) : wanted;
    for (let n = 2; n < 1000; n++) {
      const candidate = `${base} (${n})${ext}`;
      if (!exists.get(Number(userId), folder, candidate)) return candidate;
    }
    throw fail(409, 'Too many files with this name');
  }

  function acceptFile({ userId, sessionId, fileId, folder = '@dump', audit = null, req = null }) {
    const ownerId = Number(userId);
    const row = requirePendingFile(ownerId, sessionId, fileId);
    const session = requireOwnSession(ownerId, sessionId);
    let destination;
    try { destination = cleanFolderPath(folder || '@dump'); }
    catch { throw fail(400, 'Invalid destination folder'); }
    ensureFolderTree(destination, ownerId);
    const name = uniqueDisplayName(ownerId, destination, row.original_name);
    const upload = { filename: row.staged_name, originalname: name, size: Number(row.size), mimetype: row.mime || mimeForName(name) };
    let committed;
    try {
      committed = commitUploadedFiles({
      db,
      managedFiles,
      userId: ownerId,
      uploads: [upload],
      folder: destination,
      uniqueStoredName,
      beforeCommit: () => {
        const current = db.prepare(`SELECT status FROM universal_drop_files WHERE id=? AND session_id=? AND user_id=?`).get(row.id, session.id, ownerId);
        if (!current || current.status !== 'pending') throw fail(409, 'This transfer has already been handled');
      },
      afterRowsInserted: entries => {
        db.prepare(`UPDATE universal_drop_files SET status='accepted', file_id=?, original_name=?, decided_at=?
          WHERE id=? AND status='pending'`)
          .run(entries[0].id, name, new Date(now()).toISOString(), row.id);
      }
      });
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'TRANSFER_EXPIRED')) {
        throw fail(410, 'This transfer has expired and is no longer available', 'TRANSFER_EXPIRED');
      }
      throw error;
    }
    if (audit && typeof audit.record === 'function') {
      try {
        audit.record(req, { action: 'universal_drop.accept', targetType: 'universal_drop_file', targetId: row.id,
          result: 'success', actorUserId: ownerId });
      } catch (error) { console.error('[DumpBox Universal Drop] Accept audit could not be recorded:', error.message); }
    }
    return { ok: true, fileId: committed.ids[0], name, folder: destination };
  }

  function resolvePublic(token, { at = now() } = {}) {
    if (!TOKEN_PATTERN.test(String(token || ''))) return null;
    const row = db.prepare(`SELECT s.*, u.enabled AS owner_enabled FROM universal_drop_sessions s
      JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(tokenHash(token));
    if (!row || !row.owner_enabled || statusOf(row, at) !== 'active') return null;
    return row;
  }

  /**
   * Reserve upload headroom BEFORE any untrusted bytes are staged. The whole
   * check + insert runs in one IMMEDIATE transaction, so concurrent requests
   * cannot both spend the same remaining quota. Chunked callers (no
   * Content-Length) reserve the full remaining headroom, bounded by the
   * session, owner quota, disk space and the per-request file cap.
   */
  function createUploadReservation(row, { declaredBytes = null, maxFiles = 20 } = {}) {
    const declared = declaredBytes == null ? null : Number(declaredBytes);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) throw fail(400, 'Invalid upload size');
    return db.transaction(() => {
      const current = db.prepare('SELECT * FROM universal_drop_sessions WHERE id=?').get(row.id);
      if (!current || !db.prepare('SELECT enabled FROM users WHERE id=? AND enabled=1').get(current.user_id)) {
        throw fail(410, 'This receiving link is no longer active', 'LINK_INACTIVE');
      }
      if (statusOf(current) !== 'active') throw fail(410, 'This receiving link is no longer active', 'LINK_INACTIVE');
      const sessionReserved = Number(db.prepare(`SELECT COALESCE(SUM(bytes),0) AS bytes FROM quota_reservations
        WHERE user_id=? AND expires_at>? AND operation=?`).get(current.user_id, Date.now(), `universal_drop_upload:${current.id}`).bytes || 0);
      const sessionRemaining = Number(current.max_total_bytes) - Number(current.received_bytes) - sessionReserved;
      if (sessionRemaining < 1) throw fail(413, 'This receiving session has reached its total transfer limit', 'SESSION_FULL');
      const pending = Number(db.prepare(`SELECT COALESCE(SUM(size),0) AS bytes FROM universal_drop_files
        WHERE user_id=? AND status='pending'`).get(current.user_id).bytes || 0);
      const usage = db.prepare(`
        SELECT u.quota_bytes,
          COALESCE(SUM(CASE WHEN f.trashed_at IS NULL THEN f.size ELSE 0 END), 0) AS managed_used,
          COALESCE((SELECT SUM(p.size) FROM storage_provider_usage p WHERE p.user_id=u.id), 0) AS provider_used,
          COALESCE((SELECT SUM(r.bytes) FROM quota_reservations r WHERE r.user_id=u.id AND r.expires_at>?), 0) AS reserved
        FROM users u LEFT JOIN files f ON f.user_id=u.id WHERE u.id=? AND u.enabled=1 GROUP BY u.id
      `).get(Date.now(), current.user_id);
      if (!usage) throw fail(404, 'Owner account is unavailable');
      const quotaRemaining = Number(usage.quota_bytes) - Number(usage.managed_used) - Number(usage.provider_used) - Number(usage.reserved) - pending;
      let diskRemaining = Number.MAX_SAFE_INTEGER;
      if (typeof fs.statfsSync === 'function') {
        try {
          const stats = fs.statfsSync(activeRoot);
          diskRemaining = Number(stats.bavail) * Number(stats.bsize) - 64 * 1024 * 1024;
        } catch { /* statfs unsupported; commit-time checks still apply */ }
      }
      const perRequestCap = Number(current.max_file_bytes) * Math.max(1, Number(maxFiles) || 20);
      // Content-Length includes multipart framing, which is never staged to
      // disk. Use the same conservative framing allowance as precheckUpload so
      // ordinary declared-length uploads keep their existing semantics.
      const payload = declared === null ? null : Math.max(0, declared - 2 * 1024 * 1024);
      const amount = payload === null
        ? Math.max(0, Math.min(sessionRemaining, quotaRemaining, diskRemaining, perRequestCap))
        : Math.max(1, declared);
      if (payload === null) {
        if (amount < 1) {
          if (quotaRemaining < 1) throw fail(413, 'Storage quota exceeded', 'QUOTA_EXCEEDED');
          if (diskRemaining < 1) throw fail(413, 'Not enough free disk space to receive this upload', 'DISK_FULL');
          throw fail(413, 'This receiving session has reached its total transfer limit', 'SESSION_FULL');
        }
      } else {
        if (payload > sessionRemaining) throw fail(413, 'This upload is larger than the space left in the session', 'SESSION_FULL');
        if (payload > quotaRemaining) throw fail(413, 'Storage quota exceeded', 'QUOTA_EXCEEDED');
        if (payload > diskRemaining) throw fail(413, 'Not enough free disk space to receive this upload', 'DISK_FULL');
      }
      const id = crypto.randomUUID();
      const createdAt = Date.now();
      db.prepare(`INSERT INTO quota_reservations(id,user_id,operation,bytes,created_at,expires_at)
        VALUES(?,?,?,?,?,?)`).run(id, current.user_id, `universal_drop_upload:${current.id}`, amount, createdAt, createdAt + 30 * 60 * 1000);
      return { id, userId: current.user_id, bytes: amount, sessionId: current.id, sessionRemaining, quotaRemaining };
    }).immediate();
  }

  function releaseUploadReservation(reservation) {
    if (!reservation) return false;
    try { return releaseQuotaReservation(db, reservation.id, reservation.userId); }
    catch { return false; }
  }

  /**
   * Stage B5: cheap pre-flight before any bytes are staged. Kept as a shared
   * read-only helper; the receiver now reservations through
   * createUploadReservation before staging so chunked requests are covered.
   */
  function precheckUpload(row, declaredBytes = 0) {
    const declared = Number(declaredBytes);
    if (!Number.isSafeInteger(declared) || declared < 0) throw fail(400, 'Invalid upload size');
    const overhead = 2 * 1024 * 1024;
    const payload = Math.max(0, declared - overhead);
    const sessionRemaining = Number(row.max_total_bytes) - Number(row.received_bytes);
    if (payload > sessionRemaining) throw fail(413, 'This upload is larger than the space left in the session', 'SESSION_FULL');
    const pending = Number(db.prepare(`SELECT COALESCE(SUM(size),0) AS bytes FROM universal_drop_files
      WHERE user_id=? AND status='pending'`).get(row.user_id).bytes || 0);
    const usage = db.prepare(`
      SELECT u.quota_bytes,
        COALESCE(SUM(CASE WHEN f.trashed_at IS NULL THEN f.size ELSE 0 END), 0) AS managed_used,
        COALESCE((SELECT SUM(p.size) FROM storage_provider_usage p WHERE p.user_id=u.id), 0) AS provider_used,
        COALESCE((SELECT SUM(r.bytes) FROM quota_reservations r WHERE r.user_id=u.id AND r.expires_at>?), 0) AS reserved
      FROM users u LEFT JOIN files f ON f.user_id=u.id WHERE u.id=? AND u.enabled=1 GROUP BY u.id
    `).get(Date.now(), row.user_id);
    if (!usage) throw fail(404, 'Owner account is unavailable');
    const quotaRemaining = Number(usage.quota_bytes) - Number(usage.managed_used) - Number(usage.provider_used) - Number(usage.reserved) - pending;
    if (payload > quotaRemaining) throw fail(413, 'Storage quota exceeded', 'QUOTA_EXCEEDED');
    if (typeof fs.statfsSync === 'function') {
      try {
        const stats = fs.statfsSync(activeRoot);
        const free = Number(stats.bavail) * Number(stats.bsize);
        if (payload > free - 64 * 1024 * 1024) throw fail(413, 'Not enough free disk space to receive this upload', 'DISK_FULL');
      } catch (error) {
        if (error.status) throw error;
        // statfs may be unsupported on the platform; the commit-time checks
        // still protect the database and storage tree.
      }
    }
    return { sessionRemaining, quotaRemaining };
  }

  function recordUploads({ token, files, senderName = null, audit = null, req = null, reservationId = null }) {
    const uploads = Array.isArray(files) ? files : [];
    if (!uploads.length) throw fail(400, 'Choose at least one file');
    for (const file of uploads) {
      if (!file || !STAGED_PATTERN.test(String(file.filename || ''))) throw fail(400, 'Invalid upload');
      const size = Number(file.size);
      if (!Number.isSafeInteger(size) || size < 0) throw fail(400, 'Invalid upload size');
      try {
        const stat = fs.statSync(path.join(activeRoot, path.basename(file.filename)));
        if (!stat.isFile() || stat.size !== size) throw fail(410, 'A staged file is no longer available', 'TRANSFER_EXPIRED');
      } catch (error) {
        if (error.status) throw error;
        if (error.code === 'ENOENT') throw fail(410, 'A staged file is no longer available', 'TRANSFER_EXPIRED');
        throw fail(500, 'Could not read a staged upload');
      }
    }
    const sender = String(senderName == null ? '' : senderName).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || null;
    const total = uploads.reduce((sum, file) => sum + Number(file.size), 0);

    const result = db.transaction(() => {
      const row = db.prepare(`SELECT s.*, u.enabled AS owner_enabled FROM universal_drop_sessions s
        JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(tokenHash(token));
      if (!row || !row.owner_enabled || statusOf(row) !== 'active') throw fail(410, 'This receiving link is no longer active');
      for (const file of uploads) {
        if (Number(file.size) > row.max_file_bytes) throw fail(413, `Each file must be ${formatLimit(row.max_file_bytes)} or smaller`, 'FILE_TOO_LARGE');
      }
      if (row.received_bytes + total > row.max_total_bytes) throw fail(413, 'This receiving session has reached its total transfer limit', 'SESSION_FULL');
      const pending = Number(db.prepare(`SELECT COALESCE(SUM(size),0) AS bytes FROM universal_drop_files
        WHERE user_id=? AND status='pending'`).get(row.user_id).bytes || 0);
      // Release our own reservation inside the transaction before re-checking
      // quota. If any later check fails, SQLite restores the reservation.
      if (reservationId) {
        const removed = db.prepare('DELETE FROM quota_reservations WHERE id=? AND user_id=?')
          .run(reservationId, row.user_id).changes;
        if (removed !== 1) throw fail(409, 'Storage reservation expired or unavailable', 'RESERVATION_EXPIRED');
      }
      assertUserQuota(db, row.user_id, pending + total);
      const createdAt = new Date(now()).toISOString();
      const insert = db.prepare(`INSERT INTO universal_drop_files
        (session_id,user_id,staged_name,original_name,size,mime,sender_name,status,created_at)
        VALUES(?,?,?,?,?,?,?,'pending',?)`);
      for (const file of uploads) {
        const name = safeOriginalName(file.originalname);
        insert.run(row.id, row.user_id, file.filename, name, Number(file.size), mimeForName(name), sender, createdAt);
      }
      db.prepare(`UPDATE universal_drop_sessions SET received_bytes=received_bytes+?, received_count=received_count+?,
        closed_at=CASE WHEN allow_multiple=0 THEN ? ELSE closed_at END WHERE id=?`)
        .run(total, uploads.length, createdAt, row.id);
      return { sessionId: row.id, userId: row.user_id, count: uploads.length, totalBytes: total };
    }).immediate();

    if (audit && typeof audit.record === 'function') {
      try {
        audit.record(req, { action: 'universal_drop.upload', targetType: 'universal_drop_session', targetId: result.sessionId,
          result: 'success', actorUserId: result.userId, actorLabel: 'universal-drop' });
      } catch (error) { console.error('[DumpBox Universal Drop] Upload audit could not be recorded:', error.message); }
    }
    return result;
  }

  /** Remove quarantine files for sessions that ended, and abandoned rows older than the grace period. */
  function cleanup({ graceMs = PENDING_GRACE_MS } = {}) {
    const at = now();
    const cutoff = new Date(at - graceMs).toISOString();
    const rows = db.prepare(`SELECT f.* FROM universal_drop_files f JOIN universal_drop_sessions s ON s.id=f.session_id
      WHERE f.status='pending' AND (s.revoked_at IS NOT NULL OR s.closed_at IS NOT NULL OR s.expires_at<=? OR f.created_at<?)`)
      .all(new Date(at).toISOString(), cutoff);
    if (!rows.length) return { removed: 0 };
    const update = db.prepare(`UPDATE universal_drop_files SET status='failed', decided_at=? WHERE id=? AND status='pending'`);
    const decidedAt = new Date(at).toISOString();
    db.transaction(() => { for (const row of rows) update.run(decidedAt, row.id); }).immediate();
    for (const row of rows) unlinkStaged(row);
    return { removed: rows.length };
  }

  /** Delete abandoned staged uploads that never became quarantine rows (interrupted transfers). */
  function cleanupOrphans({ graceMs = 24 * 60 * 60 * 1000 } = {}) {
    const cutoff = now() - graceMs;
    let removed = 0;
    let names = [];
    try { names = fs.readdirSync(activeRoot); } catch { return { removed }; }
    const known = db.prepare('SELECT 1 FROM universal_drop_files WHERE staged_name=?');
    for (const name of names) {
      if (!STAGED_PATTERN.test(name)) continue;
      const full = path.join(activeRoot, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
        if (known.get(name)) continue;
        fs.unlinkSync(full);
        removed += 1;
      } catch (error) {
        if (error.code !== 'ENOENT') console.error('[DumpBox Universal Drop] Orphan cleanup failed:', error.message);
      }
    }
    return { removed };
  }

  /**
   * Retire terminal receiving links permanently: both expired and revoked
   * sessions. Committed files in permanent storage are never touched:
   * universal_drop_files.file_id is ON DELETE SET NULL. The quarantine rows
   * themselves are cascade-deleted with the session, so receipt metadata is
   * intentionally discarded; accepted files' files rows, owner and permissions
   * survive. Closed one-time links are kept while still unexpired and
   * unrevoked (they remain owner-visible); a closed link that is later revoked
   * is retired like any other revoked link.
   */
  function expireSessions({ at = now(), batchSize = 200 } = {}) {
    const cutoff = new Date(at).toISOString();
    const take = Math.max(1, Math.min(1000, Number(batchSize) || 200));
    const sessions = db.prepare(`SELECT id FROM universal_drop_sessions
      WHERE revoked_at IS NOT NULL OR (closed_at IS NULL AND expires_at<=?)
      ORDER BY id LIMIT ?`).all(cutoff, take);
    if (!sessions.length) return { expired: 0, stagedRemoved: 0 };
    const stagedOf = db.prepare(`SELECT staged_name FROM universal_drop_files
      WHERE session_id=? AND status IN ('pending','failed')`);
    const staged = [];
    for (const session of sessions) {
      for (const row of stagedOf.all(session.id)) staged.push(row.staged_name);
    }
    const removeReservation = db.prepare("DELETE FROM quota_reservations WHERE operation=?");
    const removeSession = db.prepare('DELETE FROM universal_drop_sessions WHERE id=?');
    db.transaction(() => {
      for (const session of sessions) {
        removeReservation.run(`universal_drop_upload:${session.id}`);
        removeSession.run(session.id);
      }
    }).immediate();
    let stagedRemoved = 0;
    for (const name of staged) {
      try {
        fs.unlinkSync(path.join(activeRoot, path.basename(name)));
        stagedRemoved += 1;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          console.error('[DumpBox Universal Drop] Expired upload cleanup failed:', error.message);
        }
      }
    }
    return { expired: sessions.length, stagedRemoved };
  }

  function formatLimit(bytes) {
    const value = Number(bytes);
    if (value >= 1024 ** 3) return `${Math.round(value / 1024 ** 3 * 10) / 10} GB`;
    if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
    return `${Math.round(value / 1024)} KB`;
  }

  return {
    createSession, listSessions, getSession, revokeSession, rejectFile, rejectAll, acceptFile,
    resolvePublic, publicInfo, precheckUpload, createUploadReservation, releaseUploadReservation,
    recordUploads, cleanup, cleanupOrphans, expireSessions, statusOf, sessionView, safeOriginalName, mimeForName, formatLimit
  };
}

module.exports = { createUniversalDropService, TOKEN_PATTERN, safeOriginalName, mimeForName };
