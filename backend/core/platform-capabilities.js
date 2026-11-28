'use strict';

/**
 * Read-only platform capability detection (Phase 2D).
 *
 * Detects whether the host can support kernel-enforced project quotas and
 * fanotify event delivery. Never mutates host state. Callers must treat any
 * capability as informational until a host-authorized activation is confirmed.
 */

const fs = require('node:fs');

function parseMounts() {
  try {
    const text = fs.readFileSync('/proc/mounts', 'utf8');
    const mounts = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      const parts = line.split(' ');
      if (parts.length < 4) continue;
      mounts.push({ device: parts[0], mountpoint: parts[1], fstype: parts[2], options: parts[3] });
    }
    return mounts;
  } catch {
    return [];
  }
}

function projectQuotaCapability(activeRoot) {
  // Read-only detection: the filesystem must be ext4/xfs with the project
  // quota feature enabled at mount time. No state is changed.
  const mounts = parseMounts();
  const target = String(activeRoot || '');
  let best = null;
  for (const mount of mounts) {
    if (!target.startsWith(mount.mountpoint)) continue;
    if (!best || mount.mountpoint.length > best.mountpoint.length) best = mount;
  }
  if (!best) {
    return { available: false, filesystem: null, reason: 'No mount found for the active storage path' };
  }
  const options = new Set(String(best.options || '').split(','));
  const prj = options.has('prjquota') || options.has('project_quota');
  const ext4 = best.fstype === 'ext4';
  const xfs = best.fstype === 'xfs';
  return {
    available: prj && (ext4 || xfs),
    filesystem: best.fstype,
    mountpoint: best.mountpoint,
    projectQuotaMounted: prj,
    supportedFilesystem: ext4 || xfs
  };
}

function fanotifyCapability() {
  // fanotify with FAN_REPORT_FID requires Linux >= 5.1; FAN_RENAME requires
  // >= 5.17. Read the running kernel version without executing commands.
  try {
    const version = String(fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8')).trim();
    const match = /^(\d+)\.(\d+)/.exec(version);
    if (!match) return { available: false, kernel: version, reason: 'Unparsable kernel version' };
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const renameEvents = major > 5 || (major === 5 && minor >= 17);
    const reportFid = major > 5 || (major === 5 && minor >= 1);
    return {
      available: reportFid,
      kernel: version,
      reportFid,
      renameEvents,
      reason: reportFid ? null : 'fanotify FAN_REPORT_FID requires Linux >= 5.1'
    };
  } catch (error) {
    return { available: false, kernel: null, reason: error.message };
  }
}

function capabilities(activeRoot) {
  return {
    projectQuota: projectQuotaCapability(activeRoot),
    fanotify: fanotifyCapability(),
    platform: process.platform,
    readonly: true
  };
}

module.exports = { capabilities, projectQuotaCapability, fanotifyCapability };
