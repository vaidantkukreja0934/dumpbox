'use strict';

/**
 * Admin storage-capability routes (Phase 2D + application integration).
 * Read-only reporting plus a safe source-level project-id mapping endpoint.
 * Host project-quota operations (inheritance/limits/verification) run only
 * when `DUMPBOX_ALLOW_HOST_QUOTA=1` is set; tests may inject a runner via
 * `DUMPBOX_TEST_HOST_RUNNER`. No host command is executed by default.
 */

const projectQuota = require('./project-quota');
const { capabilities } = require('./platform-capabilities');
const { ProjectQuotaHost } = require('./project-quota-host');
const { wrapV1Envelope } = require('./v1-envelope');

function createQuotaHost({ db, ACTIVE }) {
  let runner;
  const seam = process.env.DUMPBOX_TEST_HOST_RUNNER;
  if (seam) {
    try { runner = require(require('node:path').resolve(seam)).run; }
    catch { runner = undefined; }
  }
  return new ProjectQuotaHost({
    db,
    activeRoot: ACTIVE,
    allowHostOps: process.env.DUMPBOX_ALLOW_HOST_QUOTA === '1',
    ...(runner ? { runner } : {}),
  });
}

module.exports = function registerStorageAdmin({ app, admin, db, audit, ACTIVE }) {
  const recordAudit = (req, action, targetType, targetId, result = 'success') => {
    if (!audit?.record) return;
    try { audit.record(req, { action, targetType, targetId, result }); }
    catch (error) { throw Object.assign(new Error('Audit service is unavailable'), { status: 503 }); }
  };

  const quotaHost = createQuotaHost({ db, ACTIVE });

  // v1 aliases must reply with the machine-readable envelope.
  app.use(['/api/v1/admin/storage'], (req, res, next) =>
    wrapV1Envelope()(req, res, next));

  app.get(['/api/admin/storage/capabilities', '/api/v1/admin/storage/capabilities'], admin, (req, res) => {
    try {
      const caps = capabilities(ACTIVE);
      const rows = db.prepare('SELECT COUNT(*) c FROM users WHERE project_id IS NOT NULL').get();
      const unmapped = db.prepare('SELECT COUNT(*) c FROM users WHERE project_id IS NULL').get();
      const qh = quotaHost.summary();
      recordAudit(req, 'admin.storage.capabilities.read', 'storage', 'capabilities');
      res.set('Cache-Control', 'no-store').json({
        projectQuota: caps.projectQuota,
        fanotify: caps.fanotify,
        platform: caps.platform,
        usersWithProjectIds: rows.c,
        usersWithoutProjectIds: unmapped.c,
        quotaHost: {
          enforced: qh.enforced,
          verified: qh.capability.supported && qh.allowHostOps,
          supported: qh.capability.supported,
          mountpoint: qh.capability.mountpoint || null,
          filesystem: qh.capability.filesystem || null,
          allowHostOps: qh.allowHostOps,
        },
      });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not read storage capabilities' });
    }
  });

  app.put(['/api/admin/storage/project-ids/:userId', '/api/v1/admin/storage/project-ids/:userId'], admin, (req, res) => {
    try {
      const userId = Number(req.params.userId);
      if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: 'Invalid user id' });
      const allocated = projectQuota.allocateProjectId(db, userId);
      // When host ops are enabled, apply inheritance to the user's subtree.
      if (quotaHost.allowHostOps) {
        const rootSeg = require('./storage-ownership').ownerSegment(userId);
        const dir = require('node:path').join(ACTIVE, rootSeg);
        const ok = quotaHost.applyInheritance(dir, allocated.projectId);
        if (!ok) {
          return res.status(409).json({ error: 'Project id allocated but inheritance failed on the host subtree.', code: 'INHERITANCE_FAILED' });
        }
      }
      recordAudit(req, 'admin.storage.project_id.allocate', 'user', String(userId));
      res.set('Cache-Control', 'no-store').json({ ok: true, ...allocated });
    } catch (error) {
      res.status(error.status || 500).json({
        error: error.status ? error.message : 'Could not assign project id',
        ...(error.code ? { code: error.code } : {})
      });
    }
  });
};
