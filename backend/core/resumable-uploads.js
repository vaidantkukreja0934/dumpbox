'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertUserQuota } = require('./quota');
const { createManagedFileStore } = require('./managed-file-store');
const { createStorageEngine } = require('./storage-engine');
const { commitUploadedFiles } = require('./file-upload');
const { throwIfAborted } = require('./cancellation');

const PART_SIZE = 8 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_OPEN_SESSIONS = 5;
const SESSION_ID = /^upl_[A-Za-z0-9_-]{32}$/;
const STORED_PART = /^part-[a-f0-9]{32}\.bin$/;

function makeError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) throw makeError(503, 'UPLOAD_STORAGE_UNAVAILABLE', 'Upload staging storage is unavailable');
  try {
    fs.chmodSync(directory, 0o700);
    if ((fs.statSync(directory).mode & 0o777) !== 0o700) throw new Error('Could not apply private permissions');
  } catch (error) {
    throw Object.assign(makeError(503, 'UPLOAD_STORAGE_UNAVAILABLE', 'Upload staging storage permissions are unavailable'), { cause: error });
  }
}

function syncDirectory(directory) {
  let handle;
  try {
    handle = fs.openSync(directory, fs.constants.O_RDONLY);
    fs.fsyncSync(handle);
  } catch (error) {
    throw Object.assign(makeError(503, 'UPLOAD_STORAGE_UNAVAILABLE', 'Upload staging storage could not be synchronized'), { cause: error });
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function sessionDirectory(root, id, create = false) {
  if (!SESSION_ID.test(String(id || ''))) throw makeError(404, 'UPLOAD_NOT_FOUND', 'Upload session not found');
  if (create) ensurePrivateDirectory(root);
  const directory = path.join(root, id);
  if (path.dirname(directory) !== path.resolve(root)) throw makeError(400, 'INVALID_UPLOAD_ID', 'Upload session ID is invalid');
  if (create) ensurePrivateDirectory(directory);
  else {
    let info;
    try { info = fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') throw makeError(410, 'UPLOAD_EXPIRED', 'Upload session storage is unavailable'); throw error; }
    if (info.isSymbolicLink() || !info.isDirectory()) throw makeError(409, 'UPLOAD_STORAGE_CONFLICT', 'Upload session storage is unsafe');
  }
  return directory;
}

function partPath(root, id, name) {
  if (!STORED_PART.test(String(name || ''))) throw makeError(409, 'UPLOAD_STORAGE_CONFLICT', 'Upload part metadata is invalid');
  return path.join(sessionDirectory(root, id), name);
}

function mapFile(row) {
  return { id: Number(row.id), name: row.original_name, size: Number(row.size),
    mimeType: row.mime || null, createdAt: row.created_at, folderPath: row.folder || '' };
}

function createResumableUploadService({ db, stagingRoot, activeRoot, cleanFolderPath, dumpFolder, uniqueStoredName, audit, maxUploadBytes }) {
  if (!path.isAbsolute(stagingRoot) || !path.isAbsolute(activeRoot)) throw new TypeError('Resumable upload paths must be absolute');
  const managedFiles = createManagedFileStore({ activeRoot });
  const uploadMax = Number(maxUploadBytes);
  if (!Number.isSafeInteger(uploadMax) || uploadMax < 1) throw new TypeError('Resumable upload size limit must be a positive safe integer');
  const record = (req, action, targetType, targetId) => {
    if (typeof audit?.record !== 'function') throw makeError(503, 'AUDIT_UNAVAILABLE', 'Security audit service is unavailable');
    try { return audit.record(req, { action, targetType, targetId, result: 'success' }); }
    catch (cause) { throw Object.assign(makeError(503, 'AUDIT_UNAVAILABLE', 'Security audit service is unavailable'), { cause }); }
  };
  const getSession = (id, userId) => db.prepare(`SELECT * FROM upload_sessions WHERE id=? AND user_id=?`).get(id, userId);

  function start({ req, userId, body }) {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const size = body?.size;
    const mime = body?.mime == null || body.mime === '' ? null : body.mime;
    if (!name || name.length > 255 || name === '.' || name === '..' || /[\\/\x00-\x1f\x7f]/.test(name)) {
      throw makeError(400, 'INVALID_UPLOAD_NAME', 'File name is invalid');
    }
    if (!Number.isSafeInteger(size) || size < 0 || size > uploadMax) {
      throw makeError(size > uploadMax ? 413 : 400, size > uploadMax ? 'UPLOAD_TOO_LARGE' : 'INVALID_UPLOAD_SIZE', 'Declared upload size is invalid');
    }
    if (mime !== null && (typeof mime !== 'string' || mime.length > 255 || /[\x00-\x1f\x7f]/.test(mime))) throw makeError(400, 'INVALID_MIME_TYPE', 'MIME type is invalid');
    let folder;
    try { folder = cleanFolderPath(body?.folder || ''); }
    catch (error) { throw makeError(400, 'INVALID_FOLDER_PATH', error.message); }
    if (folder === dumpFolder || folder.startsWith(`${dumpFolder}/`)) throw makeError(400, 'INVALID_FOLDER_PATH', 'Uploads cannot be placed in DUMP');
    const id = `upl_${crypto.randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const reservationId = size > 0 ? crypto.randomUUID() : null;
    ensurePrivateDirectory(path.resolve(stagingRoot));

    db.transaction(() => {
      if (folder && !db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=?').get(userId, folder)) {
        throw makeError(404, 'PARENT_NOT_FOUND', 'Upload folder not found');
      }
      const openCount = db.prepare("SELECT COUNT(*) AS count FROM upload_sessions WHERE user_id=? AND status='open' AND expires_at>?").get(userId, now).count;
      if (Number(openCount) >= MAX_OPEN_SESSIONS) throw makeError(429, 'UPLOAD_SESSION_LIMIT', 'Too many active upload sessions');
      if (reservationId) {
        db.prepare('DELETE FROM quota_reservations WHERE expires_at<=?').run(now);
        assertUserQuota(db, userId, size);
        db.prepare(`INSERT INTO quota_reservations(id,user_id,operation,bytes,created_at,expires_at)
          VALUES(?,?,?,?,?,?)`).run(reservationId, userId, 'resumable-upload', size, now, expiresAt);
      } else {
        assertUserQuota(db, userId, 0);
      }
      db.prepare(`INSERT INTO upload_sessions(id,user_id,name,folder,size,mime,received_bytes,reservation_id,status,created_at,expires_at)
        VALUES(?,?,?,?,?,?,0,?,'open',?,?)`).run(id, userId, name, folder, size, mime, reservationId, now, expiresAt);
      record(req, 'upload.session.create', 'upload_session', id);
    }).immediate();

    return { id, partSize: PART_SIZE, expiresAt: new Date(expiresAt).toISOString() };
  }

  function ownedOpenSession(id, userId, now = Date.now()) {
    if (!SESSION_ID.test(String(id || ''))) throw makeError(404, 'UPLOAD_NOT_FOUND', 'Upload session not found');
    const session = getSession(id, userId);
    if (!session) throw makeError(404, 'UPLOAD_NOT_FOUND', 'Upload session not found');
    if (Number(session.expires_at) <= now) throw makeError(410, 'UPLOAD_EXPIRED', 'Upload session expired');
    return session;
  }

  function status({ id, userId }) {
    const session = ownedOpenSession(id, userId);
    if (session.status === 'completed') {
      const file = session.completed_file_id == null ? null : db.prepare(`SELECT id,original_name,size,mime,created_at,folder
        FROM files WHERE id=? AND user_id=?`).get(session.completed_file_id, userId);
      return { id, status: 'completed', file: file ? mapFile(file) : null };
    }
    const partCount = Math.ceil(Number(session.size) / PART_SIZE);
    return { id, status: 'open', name: session.name, size: Number(session.size), mime: session.mime,
      folder: session.folder, receivedBytes: Number(session.received_bytes), partSize: PART_SIZE,
      receivedParts: db.prepare('SELECT part_number FROM upload_parts WHERE upload_id=? ORDER BY part_number').all(id).map(row => row.part_number),
      partCount, expiresAt: new Date(Number(session.expires_at)).toISOString() };
  }

  function completedResult(session, userId) {
    const file = session.completed_file_id == null ? null : db.prepare(`SELECT id,original_name,size,mime,created_at,folder
      FROM files WHERE id=? AND user_id=?`).get(session.completed_file_id, userId);
    if (!file) throw makeError(410, 'UPLOAD_RESULT_UNAVAILABLE', 'Completed upload is no longer available');
    return { idempotent: true, file: mapFile(file) };
  }

  async function putPart({ req, id, userId, partNumber }) {
    const session = ownedOpenSession(id, userId);
    if (session.status === 'completed') throw makeError(409, 'UPLOAD_ALREADY_COMPLETED', 'Upload session is already complete');
    const number = /^(0|[1-9]\d*)$/.test(String(partNumber)) ? Number(partNumber) : NaN;
    const partCount = Math.ceil(Number(session.size) / PART_SIZE);
    if (!Number.isSafeInteger(number) || number < 0 || number >= partCount) throw makeError(400, 'INVALID_PART_NUMBER', 'Upload part number is invalid');
    const expectedSize = number === partCount - 1 ? Number(session.size) - number * PART_SIZE : PART_SIZE;
    const rawLength = req.get('content-length');
    if (rawLength !== undefined) {
      if (!/^\d+$/.test(rawLength)) throw makeError(400, 'INVALID_CONTENT_LENGTH', 'Content-Length is invalid');
      if (Number(rawLength) > expectedSize) throw makeError(413, 'PART_TOO_LARGE', 'Upload part is too large');
      if (Number(rawLength) !== expectedSize) throw makeError(400, 'PART_SIZE_MISMATCH', 'Upload part has the wrong size');
    }

    const directory = sessionDirectory(stagingRoot, id, true);
    const storedName = `part-${crypto.randomBytes(16).toString('hex')}.bin`;
    const absolute = partPath(stagingRoot, id, storedName);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const limiter = new (require('node:stream').Transform)({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > expectedSize) return callback(makeError(413, 'PART_TOO_LARGE', 'Upload part is too large'));
        hash.update(chunk);
        callback(null, chunk);
      }
    });
    try {
      await require('node:stream/promises').pipeline(req, limiter, fs.createWriteStream(absolute, { flags: 'wx', mode: 0o600 }));
      if (bytes !== expectedSize) throw makeError(400, 'PART_SIZE_MISMATCH', 'Upload part has the wrong size');
      const file = await fs.promises.open(absolute, 'r+');
      try { await file.chmod(0o600); await file.sync(); }
      finally { await file.close(); }
      syncDirectory(directory);
    } catch (error) {
      try { fs.unlinkSync(absolute); } catch {}
      throw error;
    }

    let oldName;
    try {
      oldName = db.transaction(() => {
        const current = ownedOpenSession(id, userId);
        if (current.status !== 'open') throw makeError(409, 'UPLOAD_ALREADY_COMPLETED', 'Upload session is already complete');
        const old = db.prepare('SELECT stored_name FROM upload_parts WHERE upload_id=? AND part_number=?').get(id, number);
        db.prepare(`INSERT INTO upload_parts(upload_id,part_number,stored_name,size,sha256,created_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(upload_id,part_number) DO UPDATE SET
          stored_name=excluded.stored_name,size=excluded.size,sha256=excluded.sha256,created_at=excluded.created_at`)
          .run(id, number, storedName, bytes, hash.digest('hex'), Date.now());
        const received = db.prepare('SELECT COALESCE(SUM(size),0) AS bytes FROM upload_parts WHERE upload_id=?').get(id).bytes;
        db.prepare('UPDATE upload_sessions SET received_bytes=? WHERE id=? AND user_id=? AND status=\'open\'').run(received, id, userId);
        return old?.stored_name || null;
      }).immediate();
    } catch (error) {
      try { fs.unlinkSync(absolute); } catch {}
      throw error;
    }
    if (oldName && oldName !== storedName) {
      try { fs.unlinkSync(partPath(stagingRoot, id, oldName)); } catch (error) { if (error.code !== 'ENOENT') console.error('[DumpBox resumable upload] Old part cleanup failed:', error.message); }
    }
    return { id, partNumber: number, receivedBytes: Number(getSession(id, userId).received_bytes), partSize: PART_SIZE };
  }

  async function assemble(session, parts) {
    const assemblyName = `.dumpbox-upload-pending-${Date.now()}-${crypto.randomBytes(16).toString('hex')}`;
    const destination = path.join(activeRoot, assemblyName);
    const rootInfo = fs.lstatSync(activeRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw makeError(503, 'STORAGE_UNAVAILABLE', 'Managed storage is unavailable');
    const output = await fs.promises.open(destination, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    let written = 0;
    try {
      ensurePrivateDirectory(path.resolve(stagingRoot));
      const stagedFiles = createStorageEngine({ activeRoot: path.resolve(stagingRoot) });
      for (const part of parts) {
        const partHash = crypto.createHash('sha256');
        let source;
        try {
          source = stagedFiles.createReadStream(`${session.id}/${part.stored_name}`, { area: 'active' });
          if (source.dumpboxStat.size !== Number(part.size)) {
            throw makeError(409, 'UPLOAD_PART_MISSING', 'An upload part is missing or invalid');
          }
          for await (const chunk of source) {
            hash.update(chunk);
            partHash.update(chunk);
            written += chunk.length;
            let offset = 0;
            while (offset < chunk.length) {
              const result = await output.write(chunk, offset, chunk.length - offset, null);
              if (!result.bytesWritten) throw new Error('Could not assemble upload');
              offset += result.bytesWritten;
            }
          }
        } catch (error) {
          if (error.status === 403 || error.status === 404 || ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
            throw makeError(409, 'UPLOAD_PART_MISSING', 'An upload part is missing or invalid');
          }
          throw error;
        } finally {
          source?.destroy();
        }
        if (partHash.digest('hex') !== part.sha256) throw makeError(409, 'UPLOAD_PART_CORRUPT', 'An upload part failed integrity verification');
      }
      await output.sync();
      const actualHash = hash.digest('hex');
      if (written !== Number(session.size)) throw makeError(409, 'UPLOAD_SIZE_MISMATCH', 'Upload parts do not match the declared size');
      return { assemblyName, written, actualHash };
    } catch (error) {
      try { await output.close(); } catch {}
      try { fs.unlinkSync(destination); } catch {}
      if (error.code === 'ENOENT') throw makeError(409, 'UPLOAD_PART_MISSING', 'An upload part is missing or invalid');
      throw error;
    } finally {
      try { await output.close(); } catch {}
    }
  }

  async function complete({ req, id, userId, expectedHash }) {
    const session = ownedOpenSession(id, userId);
    if (session.status === 'completed') return completedResult(session, userId);
    if (expectedHash !== undefined && expectedHash !== null && expectedHash !== '') {
      const normalized = String(expectedHash).replace(/^sha256:/i, '').toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(normalized)) throw makeError(400, 'INVALID_UPLOAD_HASH', 'SHA-256 hash is invalid');
      expectedHash = normalized;
    } else expectedHash = null;
    const partCount = Math.ceil(Number(session.size) / PART_SIZE);
    const parts = db.prepare('SELECT part_number,stored_name,size,sha256,created_at FROM upload_parts WHERE upload_id=? ORDER BY part_number').all(id);
    if (parts.length !== partCount || parts.some((part, index) => part.part_number !== index)) {
      throw makeError(409, 'UPLOAD_INCOMPLETE', 'Upload is missing one or more parts');
    }
    for (let index = 0; index < parts.length; index += 1) {
      const expected = index === parts.length - 1 ? Number(session.size) - index * PART_SIZE : PART_SIZE;
      if (Number(parts[index].size) !== expected) throw makeError(409, 'UPLOAD_INCOMPLETE', 'Upload part sizes are incomplete');
    }
    if (session.folder && !db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=?').get(userId, session.folder)) {
      throw makeError(409, 'UPLOAD_FOLDER_UNAVAILABLE', 'Upload folder is no longer available');
    }

    let assembly;
    try { assembly = await assemble(session, parts); }
    catch (error) {
      // A concurrent completion may have committed and removed the part
      // directory while this request was assembling the same session.
      const current = getSession(id, userId);
      if (current?.status === 'completed') return completedResult(current, userId);
      throw error;
    }
    try {
      if (expectedHash && expectedHash !== assembly.actualHash) throw makeError(422, 'UPLOAD_HASH_MISMATCH', 'Upload SHA-256 does not match');
      const reservation = session.reservation_id
        ? { id: session.reservation_id, bytes: Number(session.size) } : null;
      let result;
      try {
        result = commitUploadedFiles({ db, managedFiles, userId, folder: session.folder,
          uniqueStoredName, reservation,
          uploads: [{ filename: assembly.assemblyName, originalname: session.name, size: assembly.written, mimetype: session.mime }],
          beforeCommit: () => {
            const current = getSession(id, userId);
            if (!current || current.status !== 'open' || Number(current.expires_at) <= Date.now()) {
              throw makeError(409, 'UPLOAD_SESSION_CHANGED', 'Upload session changed before completion');
            }
            const currentParts = db.prepare('SELECT part_number,stored_name,size,sha256,created_at FROM upload_parts WHERE upload_id=? ORDER BY part_number').all(id);
            if (JSON.stringify(currentParts) !== JSON.stringify(parts)) throw makeError(409, 'UPLOAD_PARTS_CHANGED', 'Upload parts changed before completion');
          },
          afterRowsInserted: rows => {
            const file = rows[0];
            const changed = db.prepare(`UPDATE upload_sessions SET status='completed',reservation_id=NULL,
              completed_at=?,completed_file_id=?,expires_at=? WHERE id=? AND user_id=? AND status='open'`)
              .run(Date.now(), file.id, Date.now() + COMPLETED_RETENTION_MS, id, userId);
            if (changed.changes !== 1) throw makeError(409, 'UPLOAD_SESSION_CHANGED', 'Upload session changed before completion');
            db.prepare('DELETE FROM upload_parts WHERE upload_id=?').run(id);
            record(req, 'upload.session.complete', 'file', file.id);
          }
        });
      } catch (error) {
        const current = getSession(id, userId);
        if (current?.status === 'completed') return completedResult(current, userId);
        throw error;
      }
      const file = result.entries[0];
      try { fs.rmSync(sessionDirectory(stagingRoot, id), { recursive: true, force: true }); }
      catch (error) { console.error('[DumpBox resumable upload] Completed part cleanup pending:', error.message); }
      return { idempotent: false, file: mapFile({ ...file, original_name: file.name, mime: file.mimeType, folder: session.folder }) };
    } finally {
      try { fs.unlinkSync(path.join(activeRoot, assembly.assemblyName)); } catch {}
    }
  }

  function cancel({ req, id, userId }) {
    if (!SESSION_ID.test(String(id || ''))) throw makeError(404, 'UPLOAD_NOT_FOUND', 'Upload session not found');
    let directory;
    const cancelled = db.transaction(() => {
      const session = getSession(id, userId);
      if (!session) return false;
      if (session.status === 'completed') throw makeError(409, 'UPLOAD_ALREADY_COMPLETED', 'Upload session is already complete');
      record(req, 'upload.session.cancel', 'upload_session', id);
      db.prepare('DELETE FROM upload_sessions WHERE id=? AND user_id=?').run(id, userId);
      if (session.reservation_id) db.prepare('DELETE FROM quota_reservations WHERE id=? AND user_id=?').run(session.reservation_id, userId);
      directory = path.join(path.resolve(stagingRoot), id);
      return true;
    }).immediate();
    if (cancelled && directory) {
      try { fs.rmSync(directory, { recursive: true, force: true }); }
      catch (error) { console.error('[DumpBox resumable upload] Cancelled part cleanup pending:', error.message); }
    }
    return cancelled;
  }

  return { start, status, putPart, complete, cancel };
}

function mountResumableUploadRoutes({ app, auth, service }) {
  const sendError = (res, error, fallbackCode, fallbackMessage) => {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error('[DumpBox resumable uploads]', error.message);
    return res.status(status).json({ error: { code: status >= 500 ? fallbackCode : error.code || fallbackCode,
      message: status >= 500 ? fallbackMessage : error.message } });
  };
  const userId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);

  app.post('/api/v1/uploads', auth, (req, res) => {
    try { res.status(201).set('Cache-Control', 'private, no-store').json({ data: service.start({ req, userId: userId(req), body: req.body }) }); }
    catch (error) { sendError(res, error, 'UPLOAD_CREATE_FAILED', 'Could not start upload'); }
  });
  app.get('/api/v1/uploads/:id', auth, (req, res) => {
    try { res.set('Cache-Control', 'private, no-store').json({ data: service.status({ id: req.params.id, userId: userId(req) }) }); }
    catch (error) { sendError(res, error, 'UPLOAD_STATUS_FAILED', 'Could not load upload status'); }
  });
  app.put('/api/v1/uploads/:id/parts/:n', auth, async (req, res) => {
    try { res.set('Cache-Control', 'private, no-store').json({ data: await service.putPart({ req, id: req.params.id, userId: userId(req), partNumber: req.params.n }) }); }
    catch (error) { sendError(res, error, 'UPLOAD_PART_FAILED', 'Could not store upload part'); }
  });
  app.post('/api/v1/uploads/:id/complete', auth, async (req, res) => {
    try { res.set('Cache-Control', 'private, no-store').json({ data: await service.complete({ req, id: req.params.id, userId: userId(req), expectedHash: req.body?.hash }) }); }
    catch (error) { sendError(res, error, 'UPLOAD_COMPLETE_FAILED', 'Could not complete upload'); }
  });
  app.delete('/api/v1/uploads/:id', auth, (req, res) => {
    try {
      if (!service.cancel({ req, id: req.params.id, userId: userId(req) })) return res.status(404).json({ error: { code: 'UPLOAD_NOT_FOUND', message: 'Upload session not found' } });
      return res.set('Cache-Control', 'private, no-store').json({ data: { cancelled: true } });
    } catch (error) { sendError(res, error, 'UPLOAD_CANCEL_FAILED', 'Could not cancel upload'); }
  });
}

function cleanupResumableUploads({ db, stagingRoot, now = Date.now(), batchSize = 100, signal = null }) {
  ensurePrivateDirectory(path.resolve(stagingRoot));
  const expired = db.prepare(`SELECT id,reservation_id FROM upload_sessions
    WHERE (status='open' AND expires_at<=?) OR (status='completed' AND expires_at<=?)
    ORDER BY expires_at LIMIT ?`).all(now, now, batchSize);
  if (expired.length) db.transaction(() => {
    const dropReservation = db.prepare('DELETE FROM quota_reservations WHERE id=?');
    const dropSession = db.prepare('DELETE FROM upload_sessions WHERE id=?');
    for (const row of expired) {
      if (row.reservation_id) dropReservation.run(row.reservation_id);
      dropSession.run(row.id);
    }
  }).immediate();

  const referenced = db.prepare('SELECT 1 FROM upload_parts WHERE upload_id=? AND stored_name=?');
  const exists = db.prepare('SELECT 1 FROM upload_sessions WHERE id=?');
  const cutoff = now - 60 * 60 * 1000;
  let removed = 0;
  for (const entry of fs.readdirSync(stagingRoot, { withFileTypes: true })) {
    throwIfAborted(signal);
    if (!SESSION_ID.test(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const directory = path.join(stagingRoot, entry.name);
    const info = fs.lstatSync(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    if (!exists.get(entry.name)) {
      if (info.mtimeMs <= cutoff) { fs.rmSync(directory, { recursive: true, force: true }); removed += 1; }
      continue;
    }
    for (const part of fs.readdirSync(directory, { withFileTypes: true })) {
      throwIfAborted(signal);
      if (!STORED_PART.test(part.name) || part.isSymbolicLink() || !part.isFile()) continue;
      const absolute = path.join(directory, part.name);
      const partInfo = fs.lstatSync(absolute);
      if (!partInfo.isFile() || partInfo.isSymbolicLink() || partInfo.mtimeMs > cutoff || referenced.get(entry.name, part.name)) continue;
      fs.unlinkSync(absolute);
      removed += 1;
    }
  }
  return { expiredSessions: expired.length, orphanedPartsRemoved: removed };
}

module.exports = { PART_SIZE, SESSION_TTL_MS, createResumableUploadService, mountResumableUploadRoutes, cleanupResumableUploads };
