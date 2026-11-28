'use strict';

/**
 * Source-side kernel project-quota integration.
 *
 * This module performs the actual host-level operations needed for kernel
 * project quotas: verifying the filesystem/mount support, allocating and
 * persisting project IDs, applying project inheritance to directories, and
 * setting/verifying limits. Like the SMB provisioner it NEVER runs against the
 * real host unless `allowHostOps` is explicitly enabled; tests inject a fake
 * runner. All operations are logged to `this.history` and are rollback-aware.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { projectQuotaCapability } = require('./platform-capabilities');
const { allocateProjectId } = require('./project-quota');

const SUPPORTED_FILESYSTEMS = new Set(['ext4', 'xfs']);

function defaultRunner(cmd, args, opts) {
  const res = spawnSync(cmd, args || [], {
    input: opts && opts.input,
    encoding: 'utf8',
    timeout: 30000,
    env: Object.assign({}, process.env, { LANG: 'C' }),
  });
  return { code: res.status == null ? 1 : res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

class ProjectQuotaHost {
  constructor(opts) {
    this.activeRoot = opts.activeRoot;
    this.db = opts.db;
    this.allowHostOps = !!(opts && opts.allowHostOps);
    this.runner = (opts && opts.runner) || (this.allowHostOps ? defaultRunner : () => {
      throw new Error('Host project-quota operations are not enabled.');
    });
    this.history = [];
    // rollback journal: list of {kind:'inherit'|'limit'|'alloc', undo args}
    this._journal = [];
  }

  _requireHost() {
    if (!this.allowHostOps) throw new Error('Host project-quota operations are not enabled.');
  }

  _record(step, ok, detail) {
    this.history.push({ step, ok: !!ok, detail: detail || '', at: new Date().toISOString() });
    if (this.history.length > 200) this.history.shift();
  }

  /** DETECT: parse /proc/mounts for the best-prefix mount of activeRoot. */
  _detectMount() {
    let contents;
    // Test-only seam: allow a fixture mounts file (never set in production).
    const mountsFile = process.env.DUMPBOX_TEST_MOUNTS_FILE || '/proc/mounts';
    try { contents = fs.readFileSync(mountsFile, 'utf8'); } catch { return null; }
    let best = null;
    for (const line of contents.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 4) continue;
      const [device, mountpoint, fsType, opts] = parts;
      if (this.activeRoot === mountpoint || this.activeRoot.startsWith(mountpoint + '/')) {
        if (!best || mountpoint.length > best.mountpoint.length) {
          best = { device, mountpoint, fsType, opts };
        }
      }
    }
    return best;
  }

  /** Verify quotas are enabled and usable for the active root. */
  detect() {
    const mount = this._detectMount();
    if (!mount) {
      return { supported: false, reason: 'No mount found for active storage root' };
    }
    const supportedFs = SUPPORTED_FILESYSTEMS.has(mount.fsType);
    const quotaFlag = /\b(prjquota|project_quota)\b/.test(mount.opts);
    const usable = supportedFs && quotaFlag;
    return {
      supported: usable,
      filesystem: mount.fsType,
      mountpoint: mount.mountpoint,
      device: mount.device,
      projectQuotaMounted: quotaFlag,
      supportedFilesystem: supportedFs,
      reason: usable ? null : (!supportedFs ? `Unsupported filesystem: ${mount.fsType}` : 'Project quotas are not enabled in mount options'),
    };
  }

  /** Apply project inheritance to a directory (chattr -p <id>). */
  applyInheritance(dirPath, projectId) {
    this._requireHost();
    const res = this.runner('chattr', ['-p', String(projectId), dirPath]);
    this._record('apply-inheritance', res.code === 0, res.stderr || '');
    if (res.code === 0) this._journal.push({ kind: 'inherit', dirPath, projectId });
    return res.code === 0;
  }

  /** Read back the effective project id of a directory. */
  readInheritance(dirPath) {
    const res = this.runner('lsattr', ['-dp', dirPath]);
    if (res.code !== 0) return null;
    const m = res.stdout.match(/-p[ \t]+(\d+)/);
    return m ? Number(m[1]) : null;
  }

  /** Enforce hard/soft limits for a project id using setquota. */
  setLimits(projectId, softBytes, hardBytes) {
    this._requireHost();
    const mount = this._detectMount();
    if (!mount) return { ok: false, reason: 'No mount found' };
    const res = this.runner('setquota', ['-P', String(projectId), '-u', '0', String(softBytes), String(hardBytes), mount.mountpoint]);
    this._record('set-limits', res.code === 0, res.stderr || '');
    if (res.code === 0) this._journal.push({ kind: 'limit', projectId, softBytes, hardBytes, mountpoint: mount.mountpoint });
    return { ok: res.code === 0, stderr: res.stderr };
  }

  /** Verify effective limits via repquota. */
  readLimits(projectId) {
    const mount = this._detectMount();
    if (!mount) return null;
    const res = this.runner('repquota', ['-P', String(projectId), '-v', mount.mountpoint]);
    if (res.code !== 0) return null;
    // Expected row: <projectId> -- <soft> <hard> <grace> <used> <soft> <hard> ...
    const lines = res.stdout.split('\n').filter(l => /^\d+/.test(l.trim()));
    for (const line of lines) {
      const cells = line.trim().split(/\s+/);
      if (Number(cells[0]) === projectId) {
        return { soft: Number(cells[2]), hard: Number(cells[3]) };
      }
    }
    return null;
  }

  /** Allocate + persist a project id (reuses existing allocator). */
  allocate() {
    return allocateProjectId(this.db, this._adminId());
  }

  _adminId() {
    try { return this.db.prepare('SELECT id FROM users WHERE role = ? AND enabled = 1 ORDER BY id LIMIT 1').get('ADMIN').id; }
    catch { return 1; }
  }

  /** Rollback journal: undo everything applied so far (best effort). */
  rollback() {
    const undone = [];
    while (this._journal.length) {
      const op = this._journal.pop();
      if (op.kind === 'inherit') {
        const res = this.runner('chattr', ['-p', '0', op.dirPath]);
        if (res.code === 0) undone.push(`inherit:${op.dirPath}`);
      } else if (op.kind === 'limit') {
        const res = this.runner('setquota', ['-P', String(op.projectId), '-u', '0', '0', '0', op.mountpoint]);
        if (res.code === 0) undone.push(`limit:${op.projectId}`);
      }
    }
    this._record('rollback', undone.length > 0, undone.join(', '));
    return undone;
  }

  /** Full honest status for UI/API consumption. */
  summary() {
    const detect = this.detect();
    return {
      capability: detect,
      enforced: detect.supported ? 'kernel project quota' : 'reservation-based',
      inherited: this.history.filter(h => h.step === 'apply-inheritance' && h.ok).length,
      history: this.history.slice(-10),
      allowHostOps: this.allowHostOps,
    };
  }
}

module.exports = { ProjectQuotaHost, SUPPORTED_FILESYSTEMS, defaultRunner };
