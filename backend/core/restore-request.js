'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

/** Persist a validated restore request before publishing its startup marker. */
async function writeAuditedRestoreMarker({ audit, req, dataDir, id, marker }) {
  if (typeof audit?.record !== 'function') {
    throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
  }
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || !/^[a-f0-9]{20}$/.test(String(id)) ||
      !marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw new TypeError('Pending restore marker input is invalid');
  }
  const markerPath = path.join(dataDir, 'pending-restore.json');
  const temporaryMarker = `${markerPath}.${id}.tmp`;
  try {
    await fs.lstat(markerPath);
    throw Object.assign(new Error('A pending restore journal already exists'), { code: 'EEXIST' });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try { audit.record(req, { action: 'admin.restore.request', targetType: 'backup', targetId: id, result: 'success' }); }
  catch (cause) {
    throw Object.assign(new Error('Security audit service is unavailable', { cause }), { status: 503, code: 'AUDIT_UNAVAILABLE' });
  }
  let handle;
  let committed = false;
  try {
    handle = await fs.open(temporaryMarker, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    // Claim the stable marker name without replacing an existing recovery
    // journal. The staged content is complete and synced before publication.
    await fs.link(temporaryMarker, markerPath);
    committed = true;
    await fs.unlink(temporaryMarker).catch(() => {});
    return { markerPath, temporaryMarker };
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (!committed) await fs.rm(temporaryMarker, { force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { writeAuditedRestoreMarker };
