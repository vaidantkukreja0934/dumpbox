'use strict';

/**
 * Project-quota abstractions (Phase 2D).
 *
 * DumpBox maps one kernel project ID (users.project_id) to each user's
 * quota_bytes. This module is SOURCE-ONLY: it never executes kernel quota
 * commands, never changes filesystem state, and never activates project
 * quotas. It provides the mapping, capability reporting and consistent
 * accounting helpers used by the rest of the application.
 */

const { capabilities } = require('./platform-capabilities');
const { assertUserQuota } = require('./quota');

const MAX_PROJECT_ID = 2147483647; // int32 positive space

function projectQuotaCapability(activeRoot) {
  return capabilities(activeRoot).projectQuota;
}

function projectIdForUser(db, userId) {
  const row = db.prepare('SELECT project_id FROM users WHERE id=?').get(Number(userId));
  if (!row) throw Object.assign(new Error('User not found'), { status: 404 });
  const value = Number(row.project_id);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function setProjectId(db, userId, projectId) {
  const id = Number(projectId);
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_PROJECT_ID) {
    throw new TypeError('Invalid project id');
  }
  const result = db.prepare('UPDATE users SET project_id=? WHERE id=?').run(id, Number(userId));
  return result.changes === 1;
}

function allocateProjectId(db, userId, now = Date.now()) {
  const existing = projectIdForUser(db, userId);
  if (existing !== null) return { projectId: existing, allocated: false };
  const row = db.prepare('SELECT COALESCE(MAX(project_id),0) AS max_id FROM users').get();
  let next = Number(row.max_id) + 1;
  if (!Number.isSafeInteger(next) || next < 1) next = 1;
  if (next > MAX_PROJECT_ID) {
    // Exhausted: fall back to the first numerically free gap.
    const used = new Set(db.prepare('SELECT project_id FROM users WHERE project_id IS NOT NULL').all()
      .map(r => Number(r.project_id)));
    next = 1;
    while (used.has(next) && next < MAX_PROJECT_ID) next += 1;
  }
  if (next > MAX_PROJECT_ID) {
    throw Object.assign(new Error('No project ids remain available'), { status: 507, code: 'PROJECT_IDS_EXHAUSTED' });
  }
  if (!setProjectId(db, userId, next)) {
    throw Object.assign(new Error('Could not assign project id'), { status: 500 });
  }
  return { projectId: next, allocated: true };
}

function projectQuotaSummary(db, userId, activeRoot) {
  const capability = projectQuotaCapability(activeRoot);
  const projectId = projectIdForUser(db, userId);
  const accounting = assertUserQuota(db, userId, 0);
  return {
    capability,
    projectId,
    quotaBytes: accounting.quotaBytes,
    usedBytes: accounting.usedBytes,
    reservedBytes: accounting.reservedBytes,
    enforced: capability.available && projectId !== null ? 'kernel project quota' : 'reservation-based'
  };
}

module.exports = {
  projectQuotaCapability,
  projectIdForUser,
  setProjectId,
  allocateProjectId,
  projectQuotaSummary,
  MAX_PROJECT_ID
};
