'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

function unescapeMountField(value) {
  return String(value).replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));
}

function volumeStats(mountPoint) {
  try {
    const stats = fs.statfsSync(mountPoint);
    return {
      available: true,
      totalBytes: stats.blocks * stats.bsize,
      freeBytes: stats.bfree * stats.bsize,
      availableBytes: stats.bavail * stats.bsize
    };
  } catch (error) {
    return { available: false, errorCode: ['EACCES', 'EPERM'].includes(error.code) ? 'PERMISSION_DENIED' : 'UNAVAILABLE' };
  }
}

function discoverMounts({ platform = process.platform, mountInfoPath = '/proc/self/mountinfo' } = {}) {
  if (platform !== 'linux') return { supported: false, mounts: [], reason: 'Linux mount discovery is not supported on this host' };
  let contents;
  try { contents = fs.readFileSync(mountInfoPath, 'utf8'); }
  catch { return { supported: false, mounts: [], reason: 'Linux mount information is unavailable' }; }

  const mounts = [];
  for (const line of contents.split('\n')) {
    if (!line) continue;
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 6 || fields.length < separator + 4) continue;
    const mountPoint = path.resolve(unescapeMountField(fields[4]));
    const filesystem = fields[separator + 1];
    const source = unescapeMountField(fields[separator + 2]);
    const stats = volumeStats(mountPoint);
    mounts.push({
      mountPoint,
      filesystem,
      source,
      root: unescapeMountField(fields[3]),
      options: fields[5].split(','),
      network: ['cifs', 'smb3', 'nfs', 'nfs4'].includes(filesystem.toLowerCase()),
      ...stats
    });
  }
  return { supported: true, mounts };
}

function configuredRootStatus(roots = [], { mounts = discoverMounts().mounts } = {}) {
  return roots.map(root => {
    const label = String(root?.name || '').slice(0, 80);
    const configuredPath = String(root?.path || '');
    const networkMountRequired = root?.networkMountRequired === true;
    if (!label || !path.isAbsolute(configuredPath)) return { name: label, path: configuredPath, available: false,
      networkMountRequired, errorCode: 'INVALID_CONFIGURATION' };
    if (root?.networkMountRequired !== undefined && typeof root.networkMountRequired !== 'boolean') {
      return { name: label, path: configuredPath, available: false, networkMountRequired, errorCode: 'INVALID_CONFIGURATION' };
    }
    try {
      const info = fs.lstatSync(configuredPath);
      if (info.isSymbolicLink()) return { name: label, path: configuredPath, available: false, networkMountRequired, errorCode: 'SYMLINK_ROOT' };
      if (!info.isDirectory()) return { name: label, path: configuredPath, available: false, networkMountRequired, errorCode: 'NOT_A_DIRECTORY' };
      const canonicalPath = fs.realpathSync(configuredPath);
      fs.accessSync(canonicalPath, fs.constants.R_OK | fs.constants.X_OK);
      const stats = volumeStats(canonicalPath);
      const mount = mounts.filter(item => canonicalPath === item.mountPoint || canonicalPath.startsWith(item.mountPoint + path.sep))
        .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0] || null;
      const rootMount = mounts.find(item => path.resolve(item.mountPoint) === canonicalPath) || null;
      if (root.networkMountRequired && (!rootMount || !rootMount.network)) {
        return { name: label, path: configuredPath, available: false, readable: false, writable: false,
          networkMountRequired, errorCode: 'NETWORK_MOUNT_REQUIRED' };
      }
      const readOnly = !!mount?.options?.includes('ro');
      let writable = false;
      if (!readOnly) {
        try { fs.accessSync(canonicalPath, fs.constants.W_OK); writable = true; }
        catch (error) {
          if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
        }
      }
      return {
        name: label, path: canonicalPath, ...stats,
        readable: true, writable, readOnly,
        filesystem: mount?.filesystem || null,
        mountPoint: mount?.mountPoint || null,
        mountStatus: mount ? (mount.mountPoint === canonicalPath ? 'mountpoint' : 'within-mount') : 'unknown',
        network: !!mount?.network,
        networkMountRequired
      };
    } catch (error) {
      return {
        name: label,
        path: configuredPath,
        networkMountRequired,
        available: false,
        errorCode: ['EACCES', 'EPERM'].includes(error.code) ? 'PERMISSION_DENIED' : 'UNAVAILABLE'
      };
    }
  });
}

function hostCapabilities({ platform = process.platform, executablePaths = (process.env.PATH || '').split(path.delimiter) } = {}) {
  if (platform !== 'linux') return { platform, mountDiscovery: false, smbServer: { installed: false, status: 'unsupported-host' }, nfsServer: { installed: false, status: 'unsupported-host' }, hostMutation: 'not-implemented' };
  const executableExists = names => [...names, ...executablePaths.flatMap(directory => names.map(name => path.join(directory, path.basename(name))))].some(name => {
    try { fs.accessSync(name, fs.constants.X_OK); return true; } catch { return false; }
  });
  const smbInstalled = executableExists(['/usr/sbin/smbd', '/usr/local/sbin/smbd', '/usr/bin/smbd']);
  const nfsInstalled = executableExists(['/usr/sbin/rpc.nfsd', '/usr/sbin/nfsd', '/usr/local/sbin/rpc.nfsd']);
  return {
    platform,
    mountDiscovery: true,
    smbServer: { installed: smbInstalled, status: smbInstalled ? 'installed' : 'not-installed', serviceStatus: 'not-probed', configurationChange: 'approval-required' },
    nfsServer: { installed: nfsInstalled, status: nfsInstalled ? 'installed' : 'not-installed', serviceStatus: 'not-probed', configurationChange: 'approval-required' },
    hostMutation: 'not-implemented'
  };
}

const ADAPTER_IDS = new Set(['auto', 'linux-generic', 'docker']);
let selectedHostPort = null;

function isContainer({ env = process.env, root = '/' } = {}) {
  if (env.DOCKER || env.container) return true;
  try { if (fs.existsSync(path.join(root, '.dockerenv')) || fs.existsSync(path.join(root, 'run/.containerenv'))) return true; } catch {}
  try {
    const cgroup = fs.readFileSync(path.join(root, 'proc/self/cgroup'), 'utf8');
    return /docker|containerd|kubepods|libpod|podman/i.test(cgroup);
  } catch { return false; }
}

function createHostPort({ env = process.env, platform = process.platform, root = '/', hostname = os.hostname() } = {}) {
  const requested = String(env.DUMPBOX_HOST_ADAPTER || 'auto').trim().toLowerCase();
  if (!ADAPTER_IDS.has(requested)) {
    const error = new Error('DUMPBOX_HOST_ADAPTER must be auto, linux-generic, or docker');
    error.code = 'INVALID_HOST_ADAPTER';
    throw error;
  }
  if (requested !== 'auto' && requested === 'linux-generic' && platform !== 'linux') {
    const error = new Error('The linux-generic host adapter requires Linux');
    error.code = 'UNSUPPORTED_HOST_ADAPTER';
    throw error;
  }
  const id = requested === 'auto'
    ? (platform === 'linux' && isContainer({ env, root }) ? 'docker' : 'linux-generic')
    : requested;
  const projectRoot = path.resolve(__dirname, '../..');
  const dataDefault = id === 'docker' ? '/data' : path.join(projectRoot, 'data');
  const storageDefault = id === 'docker' ? '/storage' : path.join(projectRoot, 'storage');
  const data = path.resolve(env.DUMPBOX_DATA_DIR || dataDefault);
  const storage = path.resolve(env.DUMPBOX_STORAGE_DIR || storageDefault);
  const paths = Object.freeze({ data, storage, config: data, logs: id === 'docker' ? 'stdout/stderr' : 'system journal', temp: os.tmpdir() });
  const docker = id === 'docker';
  const scope = env.DUMPBOX_SYSTEMD_SCOPE === 'system' ? 'system' : 'user';
  const unit = String(env.DUMPBOX_SYSTEMD_UNIT || 'dumpbox.service').trim();
  const unitValid = /^[A-Za-z0-9_.@:-]+\.service$/.test(unit);
  const serviceSupported = !docker && platform === 'linux';
  const runSystemctl = (args, timeout = 4000) => {
    if (!serviceSupported) throw Object.assign(new Error('Service control is unsupported by this host adapter'), { code: 'UNSUPPORTED_CAPABILITY' });
    if (!unitValid) throw Object.assign(new Error('Configured DumpBox systemd unit name is invalid'), { code: 'INVALID_SERVICE_UNIT' });
    // The backend may be started outside a desktop session (manual service,
    // cron, ssh…): give systemctl --user a usable session bus so it can query
    // the user manager instead of failing with "could not connect to bus".
    const uid = (typeof process.getuid === 'function' && process.getuid()) || 1000;
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus`
    };
    return execFileAsync('systemctl', scope === 'system' ? args : ['--user', ...args], { timeout, maxBuffer: 256 * 1024, windowsHide: true, env });
  };
  const service = Object.freeze({
    supported: serviceSupported,
    async status() {
      const { stdout } = await runSystemctl(['show', unit, '--property=LoadState', '--property=ActiveState', '--property=SubState', '--property=UnitFileState', '--no-pager']);
      const values = Object.fromEntries(stdout.trim().split('\n').filter(Boolean).map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
      return { supported: true, unit, scope, loadState: values.LoadState || 'unknown', activeState: values.ActiveState || 'unknown', subState: values.SubState || 'unknown', enabledState: values.UnitFileState || 'unknown' };
    },
    async logs(lines = 100) {
      if (!serviceSupported) throw Object.assign(new Error('Host log access is unsupported by this adapter'), { code: 'UNSUPPORTED_CAPABILITY' });
      if (!unitValid) throw Object.assign(new Error('Configured DumpBox systemd unit name is invalid'), { code: 'INVALID_SERVICE_UNIT' });
      const count = Number.isFinite(lines) ? Math.max(20, Math.min(200, Math.trunc(lines))) : 100;
      const args = scope === 'system'
        ? ['-u', unit, '-n', String(count), '--no-pager', '-o', 'short-iso']
        : ['--user', '-u', unit, '-n', String(count), '--no-pager', '-o', 'short-iso'];
      const { stdout } = await execFileAsync('journalctl', args, { timeout: 6000, maxBuffer: 1024 * 1024, windowsHide: true });
      return stdout.split('\n').filter(Boolean).slice(-count);
    },
    async enqueue(action) {
      if (!['start', 'stop'].includes(action)) throw Object.assign(new Error('Unsupported service action'), { code: 'INVALID_SERVICE_ACTION' });
      const current = await this.status();
      if (current.loadState !== 'loaded') throw Object.assign(new Error('The configured DumpBox systemd service is not installed'), { code: 'SERVICE_NOT_INSTALLED' });
      if (action === 'stop' && current.activeState !== 'active') throw Object.assign(new Error('DumpBox is not currently running'), { code: 'SERVICE_NOT_ACTIVE' });
      if (action === 'start' && current.activeState === 'active') return { alreadyActive: true, unit };
      const transientUnit = `dumpbox-admin-${action}-${crypto.randomBytes(5).toString('hex')}.service`;
      const args = scope === 'system'
        ? ['--unit', transientUnit, '--collect', '--quiet', 'systemctl', action, unit]
        : ['--user', '--unit', transientUnit, '--collect', '--quiet', 'systemctl', '--user', action, unit];
      await execFileAsync('systemd-run', args, { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true });
      return { queued: true, action, unit };
    }
  });
  return Object.freeze({
    id,
    async detect() { return true; },
    async info() { return { os: platform, arch: process.arch, release: os.release(), runtime: docker ? 'container' : 'unknown', hostname }; },
    paths,
    service,
    async mounts() { return discoverMounts(); },
    capabilities() { return { ...hostCapabilities({ platform }), serviceControl: serviceSupported, serviceLogs: serviceSupported, hostMutation: false, dockerSocket: false }; },
    async health() {
      const inspect = target => {
        try {
          const info = fs.statSync(target);
          return { available: info.isDirectory(), readable: fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK) === undefined,
            writable: fs.accessSync(target, fs.constants.W_OK) === undefined };
        } catch (error) {
          return { available: false, readable: false, writable: false, errorCode: ['EACCES', 'EPERM'].includes(error.code) ? 'PERMISSION_DENIED' : 'UNAVAILABLE' };
        }
      };
      const dataStatus = inspect(paths.data);
      const storageStatus = inspect(paths.storage);
      const ok = dataStatus.available && dataStatus.readable && dataStatus.writable && storageStatus.available && storageStatus.readable && storageStatus.writable;
      return { ok, detail: ok ? 'Configured data and storage paths are accessible' : 'Configured data or storage paths are unavailable or not writable', paths: { data: dataStatus, storage: storageStatus } };
    }
  });
}

function getHostPort() {
  if (!selectedHostPort) selectedHostPort = createHostPort();
  return selectedHostPort;
}

module.exports = { unescapeMountField, discoverMounts, configuredRootStatus, hostCapabilities, isContainer, createHostPort, getHostPort };
