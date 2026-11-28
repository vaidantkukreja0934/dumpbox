'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { throwIfAborted } = require('./cancellation');
const ownership = require('./storage-ownership');

const MAX_JOB_RESULT_BYTES = 16 * 1024;
const JOB_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function encodeJobResult(value) {
  if (value === undefined) return null;
  let json;
  try { json = JSON.stringify(value); }
  catch { return JSON.stringify({ unavailable: true }); }
  if (typeof json !== 'string') return JSON.stringify({ unavailable: true });
  if (Buffer.byteLength(json) > MAX_JOB_RESULT_BYTES) return JSON.stringify({ truncated: true });
  return json;
}

function decodeJobResult(row) {
  if (!row) return null;
  const { result_json: resultJson, ...job } = row;
  let result = null;
  if (typeof resultJson === 'string') {
    try { result = JSON.parse(resultJson); }
    catch { result = { unavailable: true }; }
  }
  return { ...job, result };
}

function cleanupJobHistory(db, { now = Date.now(), retentionMs = JOB_HISTORY_RETENTION_MS, batchSize = 1000, signal = null } = {}) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(retentionMs) || retentionMs < 1) {
    throw new TypeError('Job history cleanup timing is invalid');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10000) {
    throw new TypeError('Job history cleanup batch size is invalid');
  }
  throwIfAborted(signal);
  const cutoff = now - retentionMs;
  return db.transaction(() => db.prepare(`DELETE FROM background_jobs WHERE id IN (
    SELECT id FROM background_jobs
    WHERE status IN ('succeeded','failed','cancelled') AND updated_at<?
    ORDER BY updated_at,id LIMIT ?
  )`).run(cutoff, batchSize).changes).immediate();
}

function createJobQueue(db, { leaseMs = 60_000, maxPayloadBytes = 64 * 1024 } = {}) {
  const now = () => Date.now();
  const activeControllers = new Map();
  let stopping = false;
  const create = db.prepare(`INSERT INTO background_jobs
    (type,payload_json,status,attempts,max_attempts,available_at,created_at,updated_at,dedupe_key)
    VALUES(?,?,'pending',0,?,?,?,?,?)`);

  function enqueue(type, payload = {}, { maxAttempts = 5, availableAt = now(), dedupeKey = null } = {}) {
    if (typeof type !== 'string' || !/^[a-z][a-z0-9_.-]{0,79}$/.test(type)) throw new TypeError('Invalid job type');
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new TypeError('Invalid job retry limit');
    const payloadJson = JSON.stringify(payload);
    if (typeof payloadJson !== 'string' || Buffer.byteLength(payloadJson) > maxPayloadBytes) throw new RangeError('Job payload is too large');
    const timestamp = now();
    if (dedupeKey !== null && (typeof dedupeKey !== 'string' || !dedupeKey || dedupeKey.length > 160)) throw new TypeError('Invalid job deduplication key');
    const insert = db.transaction(() => {
      if (dedupeKey !== null) {
        const existing = db.prepare(`SELECT id FROM background_jobs WHERE dedupe_key=? AND status IN ('pending','running')`).get(dedupeKey);
        if (existing) return Number(existing.id);
      }
      return Number(create.run(type, payloadJson, maxAttempts, availableAt, timestamp, timestamp, dedupeKey).lastInsertRowid);
    });
    return insert.immediate();
  }

  function claim({ at = now(), owner = crypto.randomUUID() } = {}) {
    return db.transaction(() => {
      db.prepare(`UPDATE background_jobs SET status='cancelled',lease_owner=NULL,lease_until=NULL,
        cancel_requested_at=NULL,result_json=NULL,updated_at=?
        WHERE status='running' AND cancel_requested_at IS NOT NULL AND lease_until<=?`).run(at, at);
      db.prepare(`UPDATE background_jobs SET status='failed',lease_owner=NULL,lease_until=NULL,
        last_error=COALESCE(last_error,'Worker lease expired after retry limit'),updated_at=?
        WHERE status='running' AND lease_until<=? AND attempts>=max_attempts`).run(at, at);
      const candidate = db.prepare(`SELECT id FROM background_jobs
        WHERE attempts < max_attempts AND (
          (status='pending' AND available_at<=?) OR (status='running' AND lease_until<=?)
        ) ORDER BY available_at,id LIMIT 1`).get(at, at);
      if (!candidate) return null;
      const update = db.prepare(`UPDATE background_jobs SET status='running',attempts=attempts+1,result_json=NULL,cancel_requested_at=NULL,
        lease_owner=?,lease_until=?,updated_at=? WHERE id=? AND (
          (status='pending' AND available_at<=?) OR (status='running' AND lease_until<=?)
        )`).run(owner, at + leaseMs, at, candidate.id, at, at);
      if (update.changes !== 1) return null;
      const row = db.prepare('SELECT * FROM background_jobs WHERE id=?').get(candidate.id);
      return { ...row, payload: JSON.parse(row.payload_json) };
    }).immediate();
  }

  function renew(job, { at = now() } = {}) {
    return db.prepare(`UPDATE background_jobs SET lease_until=?,updated_at=?
      WHERE id=? AND status='running' AND lease_owner=? AND lease_until>? AND cancel_requested_at IS NULL`)
      .run(at + leaseMs, at, job.id, job.lease_owner, at).changes === 1;
  }

  function succeed(job, { at = now(), result = undefined } = {}) {
    return db.prepare(`UPDATE background_jobs SET status=CASE WHEN cancel_requested_at IS NULL THEN 'succeeded' ELSE 'cancelled' END,
      lease_owner=NULL,lease_until=NULL,cancel_requested_at=NULL,last_error=NULL,
      result_json=CASE WHEN cancel_requested_at IS NULL THEN ? ELSE NULL END,updated_at=?
      WHERE id=? AND status='running' AND lease_owner=?`)
      .run(encodeJobResult(result), at, job.id, job.lease_owner).changes === 1;
  }

  function fail(job, error, { at = now() } = {}) {
    const message = String(error?.message || error || 'Job failed').replace(/[\r\n\0]/g, ' ').slice(0, 1000);
    const terminal = job.attempts >= job.max_attempts;
    const delay = Math.min(60 * 60 * 1000, 1000 * (2 ** Math.min(job.attempts - 1, 12)));
    return db.prepare(`UPDATE background_jobs SET
      status=CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' WHEN ? THEN 'failed' ELSE 'pending' END,
      available_at=CASE WHEN cancel_requested_at IS NULL AND ?=0 THEN ? ELSE available_at END,
      lease_owner=NULL,lease_until=NULL,cancel_requested_at=NULL,
      last_error=CASE WHEN cancel_requested_at IS NOT NULL THEN NULL ELSE ? END,
      result_json=NULL,updated_at=? WHERE id=? AND status='running' AND lease_owner=?`)
      .run(terminal ? 1 : 0, terminal ? 1 : 0, at + delay, message, at, job.id, job.lease_owner).changes === 1;
  }

  async function runOne(handlers, options) {
    if (stopping) return false;
    const job = claim(options);
    if (!job) return false;
    const handler = handlers.get(job.type);
    if (!handler) {
      fail(job, new Error(`No handler registered for ${job.type}`), options);
      return true;
    }
    let leaseLost = false;
    const controller = new AbortController();
    activeControllers.set(job.id, controller);
    const heartbeat = setInterval(() => {
      const current = db.prepare('SELECT cancel_requested_at FROM background_jobs WHERE id=? AND status=\'running\' AND lease_owner=?')
        .get(job.id, job.lease_owner);
      if (!current) { leaseLost = true; controller.abort(); return; }
      if (current.cancel_requested_at !== null) { controller.abort(); return; }
      if (!renew(job)) {
        const latest = db.prepare(`SELECT cancel_requested_at FROM background_jobs
          WHERE id=? AND status='running' AND lease_owner=?`).get(job.id, job.lease_owner);
        if (latest && latest.cancel_requested_at !== null) controller.abort();
        else { leaseLost = true; controller.abort(); }
      }
    }, Math.max(1000, Math.min(5000, Math.floor(leaseMs / 3))));
    heartbeat.unref?.();
    try {
      const result = await handler(job.payload, { id: job.id, attempt: job.attempts, signal: controller.signal });
      if (!leaseLost) {
        if (controller.signal.aborted) fail(job, Object.assign(new Error('Worker stopped before the job completed'), { name: 'AbortError' }), options);
        else succeed(job, { ...options, result });
      }
    } catch (error) {
      if (!leaseLost) fail(job, error, options);
    } finally {
      clearInterval(heartbeat);
      if (activeControllers.get(job.id) === controller) activeControllers.delete(job.id);
    }
    return true;
  }

  function get(id) { return decodeJobResult(db.prepare('SELECT * FROM background_jobs WHERE id=?').get(id)); }
  function stop() {
    stopping = true;
    for (const controller of activeControllers.values()) controller.abort();
  }
  function list({ limit = 50, before = Number.MAX_SAFE_INTEGER } = {}) {
    const bounded = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 50));
    return db.prepare('SELECT id,type,status,attempts,max_attempts,available_at,lease_until,last_error,result_json,cancel_requested_at,created_at,updated_at FROM background_jobs WHERE id<? ORDER BY id DESC LIMIT ?')
      .all(before, bounded).map(decodeJobResult);
  }
  function requestCancelWithAudit(id, req, audit, { at = now() } = {}) {
    const result = db.transaction(() => {
      if (typeof audit?.record !== 'function') throw new Error('Security audit service is unavailable');
      const job = db.prepare('SELECT status,cancel_requested_at FROM background_jobs WHERE id=?').get(id);
      if (!job) return null;
      if (job.status === 'cancelled') return { status: 'cancelled', changed: false };
      if (job.status === 'running' && job.cancel_requested_at !== null) {
        return { status: 'cancellation_requested', changed: false };
      }
      if (!['pending', 'running'].includes(job.status)) return null;
      const nextStatus = job.status === 'pending' ? 'cancelled' : 'cancellation_requested';
      const changed = job.status === 'pending'
        ? db.prepare(`UPDATE background_jobs SET status='cancelled',lease_owner=NULL,lease_until=NULL,
            result_json=NULL,updated_at=? WHERE id=? AND status='pending'`).run(at, id).changes
        : db.prepare(`UPDATE background_jobs SET cancel_requested_at=?,updated_at=?
            WHERE id=? AND status='running' AND cancel_requested_at IS NULL`).run(at, at, id).changes;
      if (changed !== 1) return null;
      audit.record(req, { action: 'admin.job.cancel', targetType: 'job', targetId: String(id), result: 'success' });
      return { status: nextStatus, changed: true };
    }).immediate();
    if (result?.status === 'cancellation_requested' && result.changed) activeControllers.get(id)?.abort();
    return result;
  }

  return Object.freeze({ enqueue, claim, renew, succeed, fail, runOne, stop, get, list, requestCancelWithAudit });
}

function mountJobAdminApi({ app, admin, queue, audit = null, db }) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('Admin job API requires the database');
  app.get('/api/admin/jobs', admin, (req, res) => {
    const rawLimit = req.query.limit === undefined ? '50' : String(req.query.limit);
    const limit = /^[0-9]+$/.test(rawLimit) ? Number(rawLimit) : NaN;
    const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
    if (!Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'Invalid job pagination' });
    try {
      const jobs = db.transaction(() => {
        const rows = queue.list({ limit, before });
        if (typeof audit?.record !== 'function') throw Object.assign(new Error('Audit service unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
        audit.record(req, { action: 'admin.jobs.list', targetType: 'job', result: 'success' });
        return rows;
      }).immediate();
      res.set('Cache-Control', 'no-store').json({ jobs });
    } catch (error) {
      console.error('[DumpBox admin jobs] Inventory failed:', String(error.message || error).slice(0, 200));
      res.status(error.status || 503).json({ error: 'Could not load jobs', code: error.code || 'ADMIN_JOB_INVENTORY_UNAVAILABLE' });
    }
  });
  app.get('/api/admin/jobs/:id', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid job ID' });
    let job;
    try {
      job = db.transaction(() => {
        const current = queue.get(id);
        if (!current) return null;
        if (typeof audit?.record !== 'function') throw Object.assign(new Error('Audit service unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
        audit.record(req, { action: 'admin.job.read', targetType: 'job', targetId: String(id), result: 'success' });
        return current;
      }).immediate();
    } catch (error) {
      console.error('[DumpBox admin jobs] Detail read failed:', String(error.message || error).slice(0, 200));
      return res.status(error.status || 503).json({ error: 'Could not load job', code: error.code || 'ADMIN_JOB_READ_UNAVAILABLE' });
    }
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.set('Cache-Control', 'no-store').json({ job: { ...job, payload_json: undefined, lease_owner: undefined } });
  });
  app.post('/api/admin/jobs/:id/cancel', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid job ID' });
    if (!queue.get(id)) return res.status(404).json({ error: 'Job not found' });
    let result;
    try { result = queue.requestCancelWithAudit(id, req, audit); }
    catch (error) {
      console.error('[DumpBox admin jobs] Could not audit cancellation:', error.message);
      return res.status(503).json({ error: 'Could not cancel the job because its audit record could not be saved' });
    }
    if (!result) return res.status(409).json({ error: 'Job is no longer cancellable' });
    res.status(result.status === 'cancellation_requested' ? 202 : 200).json({ ok: true, status: result.status });
  });
}

function cleanupStagedUploads(db, activeRoot, { now = Date.now(), retentionMs = 30 * 24 * 60 * 60 * 1000, signal = null } = {}) {
  if (typeof activeRoot !== 'string' || !path.isAbsolute(activeRoot)) throw new Error('Active storage root is invalid');
  const rootInfo = fs.lstatSync(activeRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error('Active storage root is unavailable or unsafe');
  const cutoff = now - retentionMs;
  const referenced = db.prepare('SELECT 1 FROM files WHERE stored_name=? LIMIT 1');
  let removed = 0;
  for (const entry of fs.readdirSync(activeRoot, { withFileTypes: true })) {
    throwIfAborted(signal);
    const match = /^\.dumpbox-upload-pending-(\d+)-[a-f0-9]{32}$/.exec(entry.name);
    if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
    const createdAt = Number(match[1]);
    if (!Number.isSafeInteger(createdAt) || createdAt > now) continue;
    const absolutePath = path.join(activeRoot, entry.name);
    const info = fs.lstatSync(absolutePath);
    if (!info.isFile() || info.isSymbolicLink() || Math.max(info.mtimeMs, createdAt) > cutoff) continue;
    if (referenced.get(entry.name)) continue;
    fs.unlinkSync(absolutePath);
    removed++;
  }
  return removed;
}

function parseAuditRetentionDays(value = 365) {
  const days = Number(value);
  if (!Number.isSafeInteger(days) || days < 30 || days > 3650) throw new RangeError('Audit retention must be between 30 and 3650 days');
  return days;
}

function cleanupAuditEvents(db, { now = Date.now(), retentionDays = parseAuditRetentionDays(), batchSize = 10_000 } = {}) {
  retentionDays = parseAuditRetentionDays(retentionDays);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw new RangeError('Audit cleanup batch size is invalid');
  const cutoff = new Date(now - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  return db.prepare(`DELETE FROM audit_events WHERE id IN (
    SELECT id FROM audit_events WHERE created_at < ? ORDER BY id LIMIT ?
  )`).run(cutoff, batchSize).changes;
}

const MANAGED_TEMPORARY_NAME = /^(?:\.dumpbox-(?:upload-pending|write|write-backup|replace|backup|recovery|copy|move)-|\.webdav-upload-)/;

/**
 * Read-only verification of flat managed-file roots against the files table.
 * Files are checked in bounded database pages; directory entries are streamed.
 * This deliberately reports inconsistencies without attempting data repair.
 */
async function inspectManagedStorage(db, { activeRoot, trashRoot, pageSize = 250, signal = null } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('Storage integrity database is unavailable');
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 2000) throw new RangeError('Storage integrity page size is invalid');
  const roots = { active: activeRoot, trash: trashRoot };
  const canonical = {};
  for (const [area, configured] of Object.entries(roots)) {
    if (typeof configured !== 'string' || !path.isAbsolute(configured)) throw new Error(`Storage integrity ${area} root is invalid`);
    const info = fs.lstatSync(configured);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Storage integrity ${area} root is unsafe`);
    canonical[area] = fs.realpathSync(configured);
  }
  if (canonical.active === canonical.trash) throw new Error('Storage integrity roots must be distinct');

  const counts = { checked: 0, missing: 0, sizeMismatch: 0, orphan: 0, unsafe: 0, changedDuringScan: 0 };
  const page = db.prepare('SELECT id,stored_name,size,trashed_at,user_id,storage_root,folder FROM files WHERE id>? ORDER BY id LIMIT ?');
  const stableRow = db.prepare('SELECT id,stored_name,size,trashed_at,user_id,storage_root,folder FROM files WHERE id=?');
  let cursor = 0;
  for (;;) {
    throwIfAborted(signal);
    const rows = page.all(cursor, pageSize);
    if (!rows.length) break;
    for (const row of rows) {
      throwIfAborted(signal);
      cursor = Number(row.id);
      counts.checked++;
      const area = row.trashed_at == null ? 'active' : 'trash';
      if (typeof row.stored_name !== 'string' || !row.stored_name || row.stored_name !== path.basename(row.stored_name) || row.stored_name.includes('\\') || row.stored_name.includes('\0')) {
        counts.unsafe++;
        continue;
      }
      if (row.storage_root !== 'subtree' && row.storage_root !== 'legacy') {
        counts.unsafe++;
        continue;
      }
      let rel;
      try { rel = ownership.relPathForRow(row, area); }
      catch { counts.unsafe++; continue; }
      const target = path.join(canonical[area], rel);
      if (row.storage_root === 'subtree') {
        const ownerDir = path.join(canonical[area], ownership.ownerSegment(row.user_id));
        let dirInfo;
        try { dirInfo = await fsp.lstat(ownerDir); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          const current = stableRow.get(row.id);
          if (current && current.stored_name === row.stored_name && current.size === row.size && current.trashed_at === row.trashed_at) counts.missing++;
          else counts.changedDuringScan++;
          continue;
        }
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
          counts.unsafe++;
          continue;
        }
      }
      let info;
      try { info = await fsp.lstat(target); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const current = stableRow.get(row.id);
        if (current && current.stored_name === row.stored_name && current.size === row.size && current.trashed_at === row.trashed_at) counts.missing++;
        else counts.changedDuringScan++;
        continue;
      }
      const current = stableRow.get(row.id);
      if (!current || current.stored_name !== row.stored_name || current.size !== row.size || current.trashed_at !== row.trashed_at) {
        counts.changedDuringScan++;
        continue;
      }
      if (info.isSymbolicLink() || !info.isFile()) {
        counts.unsafe++;
        continue;
      }
      try {
        const real = fs.realpathSync(target);
        if (real !== canonical[area] && !real.startsWith(canonical[area] + path.sep)) {
          counts.unsafe++;
          continue;
        }
      } catch { counts.unsafe++; continue; }
      if (info.size !== Number(row.size)) counts.sizeMismatch++;
    }
    if (rows.length < pageSize) break;
  }

  const areaMatches = db.prepare(`SELECT id,trashed_at FROM files
    WHERE stored_name=? AND ((?='active' AND trashed_at IS NULL) OR (?='trash' AND trashed_at IS NOT NULL)) LIMIT 1`);
  const scanTree = async (fullPath, area, ownerLevel) => {
    let info;
    try { info = await fsp.lstat(fullPath); }
    catch (error) {
      if (error.code === 'ENOENT') { counts.changedDuringScan++; return; }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) { counts.unsafe++; return; }
    try {
      const real = fs.realpathSync(fullPath);
      const root = canonical[area];
      if (real !== root && !real.startsWith(root + path.sep)) { counts.unsafe++; return; }
    } catch { counts.unsafe++; return; }
    const directory = await fsp.opendir(fullPath);
    for await (const entry of directory) {
      throwIfAborted(signal);
      if (entry.name === '.dumpbox-delete-pending') continue;
      if (MANAGED_TEMPORARY_NAME.test(entry.name)) continue;
      const childPath = path.join(fullPath, entry.name);
      let childInfo;
      try { childInfo = await fsp.lstat(childPath); }
      catch (error) {
        if (error.code === 'ENOENT') { counts.changedDuringScan++; continue; }
        throw error;
      }
      if (childInfo.isDirectory() && !childInfo.isSymbolicLink()) {
        // Owner level may only contain the DUMP/FILES containers; anything
        // deeper is part of the mirrored logical hierarchy.
        if (ownerLevel && entry.name !== ownership.SMB_TOP_DUMP && entry.name !== ownership.SMB_TOP_FILES) {
          counts.unsafe++;
          continue;
        }
        await scanTree(childPath, area, false);
        continue;
      }
      if (childInfo.isSymbolicLink() || !childInfo.isFile()) { counts.unsafe++; continue; }
      const match = areaMatches.get(entry.name, area, area);
      if (!match) counts.orphan++;
    }
  };

  for (const [area, root] of Object.entries(canonical)) {
    const directory = await fsp.opendir(root);
    for await (const entry of directory) {
      throwIfAborted(signal);
      if (entry.name === '.dumpbox-delete-pending') continue;
      if (MANAGED_TEMPORARY_NAME.test(entry.name)) continue;
      if (ownership.isOwnerSegment(entry.name)) {
        await scanTree(path.join(root, entry.name), area, true);
        continue;
      }
      const fullPath = path.join(root, entry.name);
      let info;
      try { info = await fsp.lstat(fullPath); }
      catch (error) {
        if (error.code === 'ENOENT') { counts.changedDuringScan++; continue; }
        throw error;
      }
      if (info.isSymbolicLink() || !info.isFile()) { counts.unsafe++; continue; }
      const match = areaMatches.get(entry.name, area, area);
      if (!match) counts.orphan++;
    }
  }
  return Object.freeze({ ...counts, issues: counts.missing + counts.sizeMismatch + counts.orphan + counts.unsafe + counts.changedDuringScan });
}

function createMaintenanceHandlers({ db, audit = null, cleanupExpiredRooms = null, cleanupOrphanedRoomFiles: cleanRoomFiles = null, cleanupStagedUploads: cleanUploads = null, cleanupResumableUploads: cleanResumableUploads = null, cleanupPendingDeletes: cleanDeletes = null, cleanupAudit: cleanAudit = null, cleanupTrash: cleanTrash = null, inspectStorage: inspectStorage = null, cleanupUniversalDrop = null }) {
  const validateEmptyPayload = payload => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) {
      throw new Error('Maintenance job payload is invalid');
    }
  };
  const makeHandler = (type, action) => (payload, job) => {
    validateEmptyPayload(payload);
    try {
      const result = action(job);
      if (result && typeof result.then === 'function') {
        return result.then(value => {
          audit?.record(null, { action: `job.${type}`, targetType: 'job', targetId: String(job.id), result: 'success' });
          return value;
        }, error => {
          if (error?.name === 'AbortError') throw error;
          audit?.record(null, { action: `job.${type}`, targetType: 'job', targetId: String(job.id), result: 'failure' });
          throw error;
        });
      }
      audit?.record(null, { action: `job.${type}`, targetType: 'job', targetId: String(job.id), result: 'success' });
      return result;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      audit?.record(null, { action: `job.${type}`, targetType: 'job', targetId: String(job.id), result: 'failure' });
      throw error;
    }
  };
  return new Map([
    ['maintenance.expire-universal-drop', makeHandler('maintenance.expire-universal-drop', () => {
      if (typeof cleanupUniversalDrop !== 'function') throw new Error('Universal Drop expiry service is unavailable');
      const result = cleanupUniversalDrop();
      return Number(result?.expired || 0);
    })],
    ['maintenance.expire-links', makeHandler('maintenance.expire-links', () => {
      const now = new Date().toISOString();
      const expire = db.transaction(() => {
        let changes = 0;
        for (const table of ['shares', 'folder_shares', 'share_bundles']) {
          changes += db.prepare(`UPDATE ${table} SET revoked_at=? WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at<=?`).run(now, now).changes;
        }
        changes += db.prepare(`UPDATE upload_requests SET revoked_at=? WHERE revoked_at IS NULL AND expires_at<=?`).run(now, now).changes;
        return changes;
      });
      return expire.immediate();
    })],
    ['maintenance.expire-localdrop', makeHandler('maintenance.expire-localdrop', () =>
      db.prepare('DELETE FROM localdrop_rooms WHERE expires_at<=?').run(Date.now()).changes
    )],
    ['maintenance.expire-reservations', makeHandler('maintenance.expire-reservations', () => {
      const now = Date.now();
      return db.transaction(() => db.prepare('DELETE FROM quota_reservations WHERE expires_at<=?').run(now).changes +
        db.prepare('DELETE FROM drop_room_reservations WHERE expires_at<=?').run(now).changes).immediate();
    })],
    ['maintenance.expire-rooms', makeHandler('maintenance.expire-rooms', ({ signal }) => {
      if (typeof cleanupExpiredRooms !== 'function') throw new Error('Drop Room cleanup service is unavailable');
      return cleanupExpiredRooms({ signal });
    })],
    ['maintenance.cleanup-room-orphans', makeHandler('maintenance.cleanup-room-orphans', ({ signal }) => {
      if (typeof cleanRoomFiles !== 'function') throw new Error('Drop Room file recovery service is unavailable');
      return cleanRoomFiles(signal);
    })],
    ['maintenance.cleanup-staged-uploads', makeHandler('maintenance.cleanup-staged-uploads', ({ signal }) => {
      if (typeof cleanUploads !== 'function') throw new Error('Staged upload cleanup service is unavailable');
      return cleanUploads(signal);
    })],
    ['maintenance.cleanup-resumable-uploads', makeHandler('maintenance.cleanup-resumable-uploads', ({ signal }) => {
      if (typeof cleanResumableUploads !== 'function') throw new Error('Resumable upload cleanup service is unavailable');
      return cleanResumableUploads(signal);
    })],
    ['maintenance.cleanup-pending-deletes', makeHandler('maintenance.cleanup-pending-deletes', ({ signal }) => {
      if (typeof cleanDeletes !== 'function') throw new Error('Pending deletion cleanup service is unavailable');
      return cleanDeletes(signal);
    })],
    ['maintenance.cleanup-audit-events', makeHandler('maintenance.cleanup-audit-events', () => {
      if (typeof cleanAudit !== 'function') throw new Error('Audit retention service is unavailable');
      return cleanAudit();
    })],
    ['maintenance.cleanup-trash', makeHandler('maintenance.cleanup-trash', ({ signal }) => {
      if (typeof cleanTrash !== 'function') throw new Error('Trash retention service is unavailable');
      return cleanTrash(signal);
    })],
    ['maintenance.cleanup-job-history', makeHandler('maintenance.cleanup-job-history', () => cleanupJobHistory(db))],
    ['maintenance.check-storage-integrity', makeHandler('maintenance.check-storage-integrity', async ({ signal }) => {
      if (typeof inspectStorage !== 'function') throw new Error('Storage integrity service is unavailable');
      const result = await inspectStorage(signal);
      if (result.issues) console.warn('[DumpBox storage integrity] Findings:', JSON.stringify(result));
      return result;
    })]
  ]);
}

function ensureMaintenanceJobs(queue, { now = Date.now(), intervalMs = 5 * 60 * 1000 } = {}) {
  const scheduled = [];
  // Expired Universal Drop links are retired immediately after boot so a
  // restart cannot resurrect stale rows even if the previous run was interrupted.
  scheduled.push(queue.enqueue('maintenance.expire-universal-drop', {}, { maxAttempts: 5, availableAt: now, dedupeKey: 'startup:maintenance.expire-universal-drop' }));
  // Interrupted filesystem work is safe to retry immediately after boot.
  for (const type of [
    'maintenance.cleanup-staged-uploads',
    'maintenance.cleanup-resumable-uploads',
    'maintenance.cleanup-pending-deletes',
    'maintenance.cleanup-room-orphans'
  ]) {
    scheduled.push(queue.enqueue(type, {}, { maxAttempts: 5, availableAt: now, dedupeKey: `startup:${type}` }));
  }
  for (const type of [
    'maintenance.expire-universal-drop',
    'maintenance.expire-links',
    'maintenance.expire-localdrop',
    'maintenance.expire-reservations',
    'maintenance.expire-rooms',
    'maintenance.cleanup-room-orphans',
    'maintenance.cleanup-staged-uploads',
    'maintenance.cleanup-resumable-uploads',
    'maintenance.cleanup-pending-deletes',
    'maintenance.cleanup-audit-events',
    'maintenance.cleanup-trash',
    'maintenance.check-storage-integrity',
    'maintenance.cleanup-job-history'
  ]) {
    const delay = type === 'maintenance.cleanup-audit-events' || type === 'maintenance.cleanup-trash' ||
      type === 'maintenance.check-storage-integrity' ||
      type === 'maintenance.cleanup-job-history'
      ? Math.max(intervalMs, 24 * 60 * 60 * 1000) : intervalMs;
    const id = queue.enqueue(type, {}, { maxAttempts: 5, availableAt: now + delay, dedupeKey: type });
    scheduled.push(id);
  }
  return scheduled;
}

module.exports = { createJobQueue, mountJobAdminApi, cleanupStagedUploads, cleanupAuditEvents, cleanupJobHistory, inspectManagedStorage, parseAuditRetentionDays, createMaintenanceHandlers, ensureMaintenanceJobs };
