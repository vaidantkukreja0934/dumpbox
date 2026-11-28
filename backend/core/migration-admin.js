'use strict';
// Administrator-only migration workflow API on top of the audited
// DataMigrationEngine. Read-only status lives in data-migration.js
// (mountMigrationStatusApi); this module adds lifecycle actions + history.
// Every action is admin-only, CSRF-protected by the global same-origin
// mutation guard, audited, and bounded. Cutover/rollback require an explicit
// { confirm: true } body. The engine instance is created lazily once per
// process; engine locks prevent concurrent operations per job.
const { DataMigrationEngine, LowSpaceError } = require('./data-migration');

function confirmError() {
  const error = new Error('This action requires explicit confirmation (confirm: true).');
  error.status = 400;
  error.code = 'CONFIRMATION_REQUIRED';
  return error;
}

function safeJobView(db) {
  const row = db.prepare('SELECT id, state, created_at, updated_at, progress, total, error FROM migration_jobs ORDER BY created_at DESC LIMIT 1').get();
  if (!row) return null;
  let manifest = null;
  try {
    manifest = JSON.parse(db.prepare('SELECT manifest FROM migration_jobs WHERE id=?').get(row.id).manifest);
  } catch {}
  return {
    id: row.id,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    progress: Number(row.progress),
    total: Number(row.total),
    error: row.error,
    counts: manifest && manifest.counts ? manifest.counts : null,
  };
}

function history(db, limit = 20) {
  const rows = db.prepare('SELECT id, state, created_at, updated_at, progress, total, error FROM migration_jobs ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map(row => {
    let counts = null;
    try {
      const manifest = JSON.parse(db.prepare('SELECT manifest FROM migration_jobs WHERE id=?').get(row.id).manifest);
      counts = manifest.counts || null;
    } catch {}
    return {
      id: row.id, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at,
      progress: Number(row.progress), total: Number(row.total), error: row.error, counts,
    };
  });
}

function mountMigrationAdminApi({ app, admin, db, audit, ACTIVE, TRASH }) {
  let engine = null;
  const getEngine = () => {
    if (!engine) {
      engine = new DataMigrationEngine({ db, audit, activeRoot: ACTIVE, trashRoot: TRASH });
    }
    return engine;
  };

  const respond = (res, payload, status = 200) => res.status(status).json(payload);

  const auditAction = (req, action, jobId, result = 'success', extra = {}) => {
    try {
      audit.record(req, { action, targetType: 'migration', targetId: jobId, result, ...extra });
    } catch {}
  };

  const handle = (fn, v1) => async (req, res) => {
    try {
      const result = await fn(req);
      respond(res, v1 ? { data: result } : result);
    } catch (error) {
      const status = error.status || (error instanceof LowSpaceError ? 507 : 409);
      const body = { error: error.message, ...(error.code ? { code: error.code } : {}) };
      respond(res, v1 ? { data: body } : body, status);
    }
  };

  const register = (method, route, fn) => {
    app[method](route, admin, handle(fn, false));
    app[method](route.replace('/api/admin/', '/api/v1/admin/'), admin, handle(fn, true));
  };

  register('get', '/api/admin/storage/migration/history', () => ({ history: history(db), latest: safeJobView(db) }));

  register('post', '/api/admin/storage/migration/inventory', async req => {
    const { job, alreadyExists } = getEngine().startInventory();
    if (alreadyExists) {
      auditAction(req, 'admin.storage.migration.inventory', job.id, 'failure', { reason: 'already_exists' });
      return { error: 'An inventory already exists for the latest migration job.', code: 'ALREADY_EXISTS', job: safeJobView(db) };
    }
    auditAction(req, 'admin.storage.migration.inventory', job.id);
    return { ok: true, job: { id: job.id, state: job.state, counts: job.manifest.counts } };
  });

  register('post', '/api/admin/storage/migration/copy', async req => {
    const requested = Number(req.body && req.body.limitBytes);
    const limitBytes = Math.min(Math.max(Number.isFinite(requested) ? requested : 64 * 1024 * 1024, 1024 * 1024), 512 * 1024 * 1024);
    const result = getEngine().copyNextBatch({ limitBytes });
    auditAction(req, 'admin.storage.migration.copy', result.jobId, result.busy ? 'busy' : 'success', { state: result.state });
    return { ...result, job: safeJobView(db) };
  });

  register('post', '/api/admin/storage/migration/verify', async req => {
    const result = getEngine().verifyStaged();
    auditAction(req, 'admin.storage.migration.verify', result.jobId, 'success', { state: result.state, verified: result.verified || 0 });
    return { ...result, job: safeJobView(db) };
  });

  register('post', '/api/admin/storage/migration/cutover', async req => {
    if (!(req.body && req.body.confirm === true)) throw confirmError();
    const result = getEngine().cutover();
    auditAction(req, 'admin.storage.migration.cutover', result.jobId, result.state === 'done' ? 'success' : 'failure', { state: result.state, applied: result.applied || 0 });
    return { ...result, job: safeJobView(db) };
  });

  register('post', '/api/admin/storage/migration/rollback', async req => {
    if (!(req.body && req.body.confirm === true)) throw confirmError();
    const result = getEngine().rollback();
    auditAction(req, 'admin.storage.migration.rollback', result.jobId, result.state === 'rolled_back' ? 'success' : 'failure', { state: result.state, applied: result.applied || 0, conflicts: result.conflicts || 0 });
    return { ...result, job: safeJobView(db) };
  });
}

module.exports = { mountMigrationAdminApi };
