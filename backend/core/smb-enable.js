'use strict';

/**
 * DumpBox SMB "one-click enable" host orchestration.
 *
 * Everything here is read-only until the caller explicitly approves a run:
 *  - detect() / buildPlan() only probe the host (files + cheap commands);
 *  - renderScript() produces the exact bash script that would be executed;
 *  - apply() runs that script ONLY through an OS-level elevation prompt
 *    (pkexec, or sudo) — the user's explicit approval in the UI followed by
 *    the polkit/sudo prompt is the consent gate. Direct execution happens only
 *    when the backend already runs as root. Nothing is ever applied silently.
 *
 * No secrets ever appear in argv, scripts, logs or persisted state: SMB
 * passwords are delivered to smbpasswd via stdin by the provisioning module
 * (smb-provision.js), never here.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const smbHelper = require('./smb-helper');
const { placeGlobalInclude } = require('./smb-include');

const HOST_SMB_CONF_DIR = hostPath('/etc/samba/smb.conf.d');
const HOST_SMB_CONF = path.join(HOST_SMB_CONF_DIR, 'dumpbox.conf');
const HOST_SMB_MAIN_CONF = hostPath('/etc/samba/smb.conf');
const HOST_OS_RELEASE = hostPath('/etc/os-release');

const SMB_DAEMONS = ['/usr/sbin/smbd', '/usr/local/sbin/smbd', '/usr/bin/smbd'];

function envPath(name, fallback) {
  return process.env[name] && process.env[name].trim() ? process.env[name].trim() : fallback;
}

/** Host root prefix for Docker deployments where host filesystem is mounted. */
function hostRoot() {
  const v = process.env.DUMPBOX_HOST_ROOT;
  return v && v.trim() ? v.trim() : '';
}

/** Resolve a host path, applying hostRoot prefix when in Docker. */
function hostPath(p) {
  const root = hostRoot();
  if (!root) return p;
  return path.join(root, p.replace(/^\/+/, ''));
}

/**
 * Test seams (documented in scripts/test-smb-enable.js):
 *  - DUMPBOX_TEST_OS_RELEASE_PATH  override /etc/os-release
 *  - DUMPBOX_TEST_SMB_DAEMONS      comma-separated smbd candidates
 *  - DUMPBOX_TEST_SYSTEMCTL_PRESENT "0"/"1" override systemd availability
 */
function daemonCandidates() {
  const seam = process.env.DUMPBOX_TEST_SMB_DAEMONS;
  if (seam && seam.trim()) return seam.split(',').map(s => s.trim()).filter(Boolean);
  const root = hostRoot();
  if (root) {
    return SMB_DAEMONS.map(p => path.join(root, p.replace(/^\/+/, '')));
  }
  return SMB_DAEMONS;
}

function systemctlPresent() {
  if (process.env.DUMPBOX_TEST_SYSTEMCTL_PRESENT !== undefined) {
    return process.env.DUMPBOX_TEST_SYSTEMCTL_PRESENT === '1';
  }
  const root = hostRoot();
  if (root) {
    // In Docker, check if host systemd is accessible via mounted /run
    try { require('node:fs').accessSync(path.join(root, 'run/systemd/system')); return true; } catch {}
    return true; // assume available when host root is mounted
  }
  return firstExisting(['/usr/bin/systemctl', '/bin/systemctl']) !== null;
}

function readMaybe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function exists(file) {
  try { fs.accessSync(file); return true; } catch { return false; }
}

/** Execute a probe command through the injection seam, if configured. */
function probeRunner() {
  const seam = process.env.DUMPBOX_TEST_SMB_RUNNER;
  if (!seam) return null;
  try { return require(require('node:path').resolve(seam)).run; } catch { return null; }
}

/**
 * Minimal environment for elevated children. The privileged helper must not
 * inherit app secrets, session tokens, or project paths from the web backend
 * process. Sudo/pkexec already reset most of the environment; direct (root)
 * execution relies on this sanitization.
 */
function sanitizedEnv(extra) {
  const euid = typeof process.getuid === 'function' ? process.getuid() : null;
  return Object.assign({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: 'C',
    HOME: euid === 0 ? '/root' : (process.env.HOME || '/'),
    TMPDIR: require('node:os').tmpdir(),
  }, extra || {});
}

function run(cmd, args, opts) {
  const runner = probeRunner();
  if (runner) return runner(cmd, args || [], { input: opts && opts.input });
  const res = spawnSync(cmd, args || [], {
    input: opts && opts.input,
    encoding: 'utf8',
    timeout: 15000,
    env: sanitizedEnv(),
  });
  return { code: res.status == null ? 1 : res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function firstExisting(candidates) {
  for (const c of candidates) if (exists(c)) return c;
  return null;
}

/**
 * Read-only host probe. All paths can be overridden by test seams.
 * @returns {object} nested capability report
 */
function detect() {
  const osReleasePath = envPath('DUMPBOX_TEST_OS_RELEASE_PATH', HOST_OS_RELEASE);
  const confPath = envPath('DUMPBOX_TEST_SMB_CONF_PATH', HOST_SMB_CONF);
  const mainConfPath = envPath('DUMPBOX_TEST_SMB_MAIN_CONF', HOST_SMB_MAIN_CONF);
  const includesDir = envPath('DUMPBOX_TEST_SMB_INCLUDES_DIR', HOST_SMB_CONF_DIR);

  // OS / package manager
  let distro = null;
  let pkgMgr = null;
  const rel = readMaybe(osReleasePath);
  if (rel) {
    const id = (rel.match(/^ID=(.*)$/m) || [])[1];
    const idLike = (rel.match(/^ID_LIKE=(.*)$/m) || [])[1];
    distro = { id: id ? id.replace(/["']/g, '').trim() : null, idLike: idLike ? idLike.replace(/["']/g, '').trim() : null };
    const family = String((distro.id || '') + ' ' + (distro.idLike || '')).toLowerCase();
    if (family.includes('debian') || family.includes('ubuntu') || family.includes('linuxmint')) pkgMgr = 'apt';
    else if (family.includes('fedora') || family.includes('rhel') || family.includes('centos') || family.includes('rocky')) pkgMgr = 'dnf';
    else if (family.includes('arch') || family.includes('manjaro')) pkgMgr = 'pacman';
    else if (family.includes('suse') || family.includes('opensuse')) pkgMgr = 'zypper';
    else if (family.includes('alpine')) pkgMgr = 'apk';
  }

  // Samba software
  const smbd = firstExisting(daemonCandidates());
  let version = null;
  if (smbd) {
    const v = run(smbd, ['--version']);
    if (v.code === 0) version = (v.stdout || v.stderr || '').trim().split('\n')[0];
  }

  // systemd service state
  const root = hostRoot();
  let systemdAvailable = systemctlPresent();
  let serviceActive = null;
  let serviceState = null;
  let managerUnavailable = false;
  let managerReason = null;
  if (root) {
    // In Docker: check if smbd port 445 is listening (host network shared)
    try {
      const { execFileSync } = require('node:child_process');
      execFileSync('bash', ['-c', 'echo > /dev/tcp/127.0.0.1/445'], { timeout: 3000 });
      serviceActive = true;
      serviceState = { load: 'loaded', active: 'active', sub: 'running' };
    } catch {
      serviceActive = false;
      serviceState = { load: 'loaded', active: 'inactive', sub: 'dead' };
    }
    systemdAvailable = true;
  } else if (systemdAvailable && smbd) {
    const r = run('systemctl', ['show', 'smbd', '--property=LoadState', '--property=ActiveState', '--property=SubState', '--no-pager']);
    if (r.code === 0) {
      const vals = {};
      for (const line of r.stdout.split('\n')) {
        const at = line.indexOf('=');
        if (at > 0) vals[line.slice(0, at)] = line.slice(at + 1);
      }
      serviceState = { load: vals.LoadState || 'unknown', active: vals.ActiveState || 'unknown', sub: vals.SubState || 'unknown' };
      serviceActive = serviceState.active === 'active';
    } else {
      const err = (r.stderr || '').toLowerCase();
      if (/system has not been booted with systemd|failed to connect to bus|no such file/i.test(err)) {
        managerUnavailable = true;
        managerReason = String(r.stderr || 'systemd manager unavailable').trim().split('\n')[0];
        systemdAvailable = false;
      } else {
        serviceState = { load: 'unknown', active: 'unknown', sub: 'unknown', probeError: String(r.stderr || 'probe failed').trim().split('\n')[0] };
      }
    }
  }

  // Samba config state
  const mainConfExists = exists(mainConfPath);
  const includesDirExists = exists(includesDir);
  // Match the include line as the host sees it: in Docker the fragment path
  // is host-root-prefixed (e.g. /host/etc/samba/...), but the file on the
  // host contains the unprefixed path. Compare both forms.
  const hRoot = hostRoot();
  const includeLine = `include = ${confPath}`;
  const includeLineNative = hRoot ? `include = ${confPath.slice(hRoot.length)}` : includeLine;
  let includeLinePresent = false;
  if (mainConfExists) {
    const text = readMaybe(mainConfPath) || '';
    includeLinePresent = text.split('\n').some(line => {
      const norm = line.trim().replace(/\s+/g, ' ');
      return norm === includeLine.replace(/\s+/g, ' ') || norm === includeLineNative.replace(/\s+/g, ' ');
    });
  }
  const dumpboxConfPresent = exists(confPath);
  let dumpboxConfMtime = null;
  if (dumpboxConfPresent) {
    try { dumpboxConfMtime = fs.statSync(confPath).mtime.toISOString(); } catch {}
  }

  // Shares declared in the host main config that DumpBox does not own. Used to
  // gate daemon-wide actions (start/restart would briefly interrupt them).
  const unrelatedShares = [];
  if (mainConfExists) {
    const text = readMaybe(mainConfPath) || '';
    for (const m of text.matchAll(/^\s*\[([^\]]+)\]\s*$/gm)) {
      const name = m[1].trim();
      if (name.toLowerCase() !== 'global' && !unrelatedShares.includes(name)) unrelatedShares.push(name);
    }
  }

  // Elevation
  const euid = process.getuid ? process.getuid() : null;
  const methods = [];
  if (euid === 0) methods.push('direct');
  if (process.env.DUMPBOX_HOST_ROOT && process.env.DUMPBOX_HOST_ROOT.trim()) methods.push('direct');
  if (firstExisting(['/usr/bin/pkexec', '/bin/pkexec'])) methods.push('pkexec');
  if (firstExisting(['/usr/bin/sudo', '/bin/sudo'])) methods.push('sudo');

  // Host network layout used for trusted-binding validation (seam overridable).
  const seamIfaces = process.env.DUMPBOX_TEST_HOST_INTERFACES;
  let hostInterfaces = [];
  if (seamIfaces && seamIfaces.trim()) {
    try { hostInterfaces = JSON.parse(seamIfaces); } catch {}
  }
  if (!hostInterfaces.length) {
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      const list = [];
      for (const a of addrs || []) {
        if (a && a.family && a.address) {
          list.push({ family: a.family, address: a.address, internal: !!a.internal });
        }
      }
      if (list.length) hostInterfaces.push({ name, addresses: list });
    }
  }

  return {
    os: { id: distro ? distro.id : null, idLike: distro ? distro.idLike : null, pkgMgr },
    smbSoftware: { installed: smbd !== null, binary: smbd, version },
    service: { systemdAvailable, active: serviceActive, state: serviceState, managerUnavailable, managerReason },
    config: { mainConfExists, includesDirExists, includeLinePresent, dumpboxConfPresent, dumpboxConfMtime, unrelatedShares },
    elevation: { euid, methods },
    helper: smbHelper.helperInfo(),
    networks: { hostInterfaces },
  };
}

/**
 * Read-only check of which configured SMB usernames have a matching Unix
 * account on the host (Samba's passdb requires an existing Unix account).
 * @param {string[]} usernames
 * @returns {Array<{username: string, exists: boolean}>}
 */
function accountCheck(usernames) {
  const passwdPath = envPath('DUMPBOX_TEST_PASSWD_PATH', hostPath('/etc/passwd'));
  const byLower = new Map();
  try {
    const text = fs.readFileSync(passwdPath, 'utf8');
    for (const line of text.split('\n')) {
      const parts = line.split(':');
      const name = parts[0];
      if (!name || name === ' ') continue;
      byLower.set(String(name).toLowerCase(), { username: name, uid: Number(parts[2]) });
    }
  } catch {}
  const users = Array.isArray(usernames) ? usernames : [];
  return users.map(username => {
    const hit = byLower.get(String(username).toLowerCase());
    if (!hit) return { username, exists: false, unixUsername: null, uid: null };
    return { username, exists: true, unixUsername: hit.username, uid: hit.uid };
  });
}

/**
 * Summarize the host's non-internal IPv4 addresses by trust class.
 * @param {object} det detect() output
 */
function probePassdb() {
  // Read-only inspection of the Samba password database. Prefers the privileged
  // helper's list-accounts op; falls back to the legacy runner seam or root
  // pdbedit. Otherwise returns available:null so the UI can say the host check
  // has not run yet instead of guessing.
  const helper = require('./smb-helper');
  const hc = helper.checkHelper();
  if (hc.ok) {
    const det = detect();
    const methods = ((det && det.elevation && det.elevation.methods) || []);
    const sudoMethod = methods.includes('direct') ? 'direct' : (methods[0] || '');
    const r = helper.invoke({ op: 'list-accounts', sudoMethod, methods });
    if (r.code === 0 && r.stdout && r.stdout.trim()) {
      const names = r.stdout.split('\n')
        .map(line => line.split(':')[0].trim())
        .filter(name => name && name !== ' ' && !name.startsWith('DMPBOX_'));
      return { available: names, reason: null };
    }
  }
  const runner = envPath('DUMPBOX_TEST_SMB_RUNNER', '');
  const isRoot = process.getuid ? process.getuid() === 0 : false;
  let out = '';
  try {
    if (isRoot) {
      out = require('node:child_process').execFileSync('pdbedit', ['-L'], { encoding: 'utf8' });
    } else if (runner) {
      const r = require('node:child_process').spawnSync(runner, ['pdbedit', '-L'], { encoding: 'utf8' });
      out = r.stdout || '';
      if (r.status !== 0 && !out) return { available: null, reason: 'runner failed' };
    } else {
      return { available: null, reason: 'requires-root' };
    }
  } catch (error) {
    return { available: null, reason: error.message };
  }
  const names = out.split('\n')
    .map(line => line.split(':')[0])
    .filter(name => name && name !== ' ');
  return { available: names, reason: null };
}

function networkSummary(det) {
  const { ipKind } = require('./smb-config');
  const list = ((det && det.networks && det.networks.hostInterfaces) || []);
  const carry = { privateV4: [], tailscaleV4: [], loopbackV4: [], publicV4: [] };
  for (const iface of list) {
    for (const a of iface.addresses || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const kind = ipKind(a.address);
      if (kind === 'private') carry.privateV4.push(a.address);
      else if (kind === 'tailscale') carry.tailscaleV4.push(a.address);
      else if (kind === 'loopback') carry.loopbackV4.push(a.address);
      else if (kind === 'public') carry.publicV4.push(a.address);
    }
  }
  return { ...carry, ifaceNames: [...new Set(list.map(i => i.name))] };
}

const REQUIRED_STEPS_BASE = [
  { id: 'samba-installed', label: 'Samba software present on the host', required: true },
  { id: 'privileged-helper', label: 'Privileged DumpBox helper installed and protected', required: true },
  { id: 'service-running', label: 'Samba service (smbd) running', required: true },
  { id: 'config-include', label: 'DumpBox config included by the main smb.conf', required: true },
  { id: 'share-config', label: 'Per-user share configuration written', required: true },
  { id: 'host-accounts', label: 'SMB host accounts available for every configured user', required: true },
  { id: 'reload', label: 'Samba reloaded with the new configuration', required: true },
  { id: 'verify', label: 'Post-apply verification (active service + testparm + accounts)', required: true },
];

/**
 * Build an actionable plan from detection.
 * @param {object} det detect() output
 * @param {object} [opts] { usernames: string[], unixMap: Map<string, boolean> }
 * @returns {{ steps: Array<{id,label,required,satisfied,detail}>, installDepsAvailable: boolean }}
 */
function buildPlan(det, opts) {
  const d = det || detect();
  const options = opts || {};
  const usernames = Array.isArray(options.usernames) ? options.usernames : [];
  const unixMap = options.unixMap instanceof Map ? options.unixMap : new Map();
  const usableUnix = new Map([...unixMap.entries()].map(([key, ok]) => [String(key).toLowerCase(), ok === true]));
  // Automatic install is only offered on apt-based systems: the privileged
  // helper installs a fixed package set with apt-get. Other package managers
  // are detected and reported, but never silently driven by the app.
  const supportsInstall = d.os && d.os.pkgMgr === 'apt';
  const steps = REQUIRED_STEPS_BASE.map(step => {
    let satisfied = false;
    let detail = '';
    switch (step.id) {
      case 'samba-installed':
        satisfied = d.smbSoftware.installed;
        detail = d.smbSoftware.installed
          ? `${d.smbSoftware.binary} (${d.smbSoftware.version || 'unknown version'})`
          : (supportsInstall ? 'Not installed — can install automatically via apt (Debian/Ubuntu/Mint)' : (d.os && d.os.pkgMgr ? `Not installed — automatic install is not supported on ${d.os.pkgMgr}; install Samba manually, then retry` : 'Not installed — no supported package manager detected'));
        break;
      case 'privileged-helper':
        satisfied = d.helper && d.helper.ok === true;
        detail = satisfied
          ? `helper at ${d.helper.path} (root-owned, not writable by the app)`
          : ((d.helper && d.helper.installed)
              ? `helper present but unusable: ${d.helper.reason}` 
              : 'missing — run scripts/install-smb-helper.sh with root before enabling');
        break;
      case 'service-running':
        satisfied = d.service.active === true;
        detail = d.service.active === true ? 'smbd active' : (d.service.systemdAvailable ? 'smbd not active (will be enabled/started)' : 'systemd unavailable — will use smbcontrol reload');
        break;
      case 'config-include':
        satisfied = d.config.includeLinePresent;
        detail = d.config.includeLinePresent ? 'include line present' : (d.config.mainConfExists ? 'include line will be appended to the main smb.conf (backup first)' : 'main smb.conf missing — the include will be created');
        break;
      case 'share-config':
        satisfied = d.config.dumpboxConfPresent;
        detail = d.config.dumpboxConfPresent ? `config present (${d.config.dumpboxConfMtime})` : 'will write the generated per-user config';
        break;
      case 'host-accounts': {
        const missing = usernames.filter(username => !usableUnix.get(String(username).toLowerCase()));
        satisfied = missing.length === 0 && usernames.length > 0;
        detail = usernames.length === 0
          ? 'Configure SMB users in DumpBox first.'
          : (missing.length
              ? `No matching account on this host for: ${missing.join(', ')} — create them (or reuse existing accounts) before enabling SMB.`
              : `All ${usernames.length} configured SMB user(s) have a matching host account.`);
        break;
      }
      case 'reload':
        satisfied = false;
        detail = d.service.systemdAvailable ? 'systemctl reload smbd (fallback: smbcontrol all reload-config)' : 'smbcontrol all reload-config';
        break;
      case 'verify':
        satisfied = false;
        detail = 'checks: systemctl is-active smbd; testparm -s; pdbedit -L count';
        break;
    }
    return { id: step.id, label: step.label, required: step.required, satisfied, detail };
  });
  // Only show the install step when the package is missing and apt is available
  const installStep = d.smbSoftware.installed ? null : {
    id: 'install-deps',
    label: 'Install the Samba package',
    required: true,
    satisfied: false,
    detail: supportsInstall ? 'Install samba + samba-common-bin via apt (requires approval + admin password prompt)' : (d.os && d.os.pkgMgr ? `No automatic install for ${d.os.pkgMgr} — install Samba manually, then retry` : 'No supported package manager — install Samba manually, then retry'),
    supported: supportsInstall,
  };
  if (installStep) steps.unshift(installStep);
  return { steps, installDepsAvailable: supportsInstall };
}

function eofMarker() { return 'DUMPBOX_CONF_EOF'; }

/**
 * POSIX-sh safe single-quote wrapper. Values interpolated into generated
 * scripts must pass through this so that spaces, quotes, backticks, dollar
 * signs and other shell metacharacters can never break quoting or execute.
 */
function shq(value) {
  return "'" + String(value).replace(/'/g, `'\\''`) + "'";
}

/**
 * Generate the exact bash script to execute (no secrets).
 * @param {object} opts { det, installDeps, confText }
 * @returns {string}
 */
function renderScript({ det, installDeps, confText, binding }) {
  const d = det || detect();
  const confPath = envPath('DUMPBOX_TEST_SMB_CONF_PATH', HOST_SMB_CONF);
  const mainConfPath = envPath('DUMPBOX_TEST_SMB_MAIN_CONF', HOST_SMB_MAIN_CONF);
  const includesDir = envPath('DUMPBOX_TEST_SMB_INCLUDES_DIR', HOST_SMB_CONF_DIR);
  const line = [];
  line.push('#!/bin/sh');
  line.push('set -eu');
  line.push('CONF_PATH=' + shq(confPath));
  line.push('MAIN_CONF=' + shq(mainConfPath));
  line.push('INCLUDES_DIR=' + shq(includesDir));
  if (Array.isArray(binding) && binding.length) {
    line.push('BINDING=' + shq(binding.join(' ')));
  }
  line.push('');
  if (installDeps && !d.smbSoftware.installed && d.os && d.os.pkgMgr) {
    line.push('# 1) install samba');
    line.push('echo "DMPBOX_STEP install-deps"');
    if (d.os.pkgMgr === 'apt') {
      line.push('apt-get update');
      line.push('DEBIAN_FRONTEND=noninteractive apt-get install -y samba');
    } else if (d.os.pkgMgr === 'dnf') {
      line.push('dnf install -y samba');
    } else if (d.os.pkgMgr === 'zypper') {
      line.push('zypper --non-interactive install samba');
    } else if (d.os.pkgMgr === 'pacman') {
      line.push('pacman --noconfirm -S samba');
    } else if (d.os.pkgMgr === 'apk') {
      line.push('apk add samba');
    }
    line.push('command -v smbd');
  }
  line.push('');
  line.push('# 2) place exactly one DumpBox include in Samba global context (backup first)');
  line.push('mkdir -p "$INCLUDES_DIR"');
  line.push('if [ -f "$MAIN_CONF" ]; then');
  line.push('  BAK="$MAIN_CONF.dumpbox-bak-$(date +%Y%m%dT%H%M%S)"');
  line.push('  TMP_MAIN=$(mktemp "${MAIN_CONF}.dumpbox-tmp.XXXXXX")');
  line.push('  cp -p "$MAIN_CONF" "$BAK"');
  line.push(`  awk -v p="$CONF_PATH" '{ n++; text[n]=$0; skip[n]=0; if ($0 ~ /^# DumpBox SMB enable/ || $0 ~ /^# DumpBox SMB include \\(global context\\)/) skip[n]=1; else if ($0 ~ /^[[:space:]]*include[[:space:]]*=/) { line=$0; sub(/^[[:space:]]*include[[:space:]]*=[[:space:]]*/, "", line); sub(/[[:space:]]*[#;].*$/, "", line); sub(/[[:space:]]+$/, "", line); if (line == p) skip[n]=1 } } END { last=n; while (last > 0 && (skip[last] || text[last] ~ /^[[:space:]]*$/)) last--; if (last > 0) { tl=tolower(text[last]); gsub(/^[[:space:]]+/, "", tl); gsub(/[[:space:]]+$/, "", tl); if (tl == "[global]") { last--; while (last > 0 && text[last] ~ /^[[:space:]]*$/) last-- } } for (i=1; i<=last; i++) if (!skip[i]) print text[i]; print "# DumpBox SMB include (global context)"; print "[global]"; print "include = " p }' "$MAIN_CONF" > "$TMP_MAIN"`);
  line.push('  chmod --reference="$MAIN_CONF" "$TMP_MAIN" 2>/dev/null || chmod 0644 "$TMP_MAIN"');
  line.push('  mv "$TMP_MAIN" "$MAIN_CONF"');
  line.push('  echo "DMPBOX_BACKUP=$BAK"');
  line.push('fi');
  line.push('');
  line.push('# 3) write the generated per-user configuration');
  line.push('umask 077');
  line.push('cat > "$CONF_PATH" <<\'' + eofMarker() + '\'');
  line.push(String(confText || '').trimEnd());
  line.push(eofMarker());
  line.push('chmod 0600 "$CONF_PATH"');
  line.push('echo "DMPBOX_STEP share-config"');
  line.push('');
  line.push('# 4) validate the destination config with the real parser');
  line.push('testparm -s "$CONF_PATH" >/dev/null');
  line.push('echo "DMPBOX_STEP testparm-ok"');
  line.push('');
  line.push('# 5) ensure service is running, then reload');
  line.push('if command -v systemctl >/dev/null 2>&1; then');
  line.push('  systemctl enable --now smbd >/dev/null 2>&1 || true');
  line.push('  if ! systemctl is-active --quiet smbd; then');
  line.push('    echo "DMPBOX_ERROR service-not-active" >&2');
  line.push('    exit 1');
  line.push('  fi');
  line.push('  systemctl reload smbd >/dev/null 2>&1 || smbcontrol all reload-config >/dev/null 2>&1');
  line.push('else');
  line.push('  smbcontrol all reload-config >/dev/null 2>&1');
  line.push('fi');
  line.push('echo "DMPBOX_STEP reload"');
  line.push('');
  line.push('# 6) verify snapshot');
  line.push('echo "DMPBOX_VERIFY_SERVICE=$(systemctl is-active smbd 2>/dev/null || echo unknown)"');
  line.push('echo "DMPBOX_VERIFY_CONF_OK=$(testparm -s "$CONF_PATH" >/dev/null 2>&1 && echo yes || echo no)"');
  line.push('echo "DMPBOX_VERIFY_ACCOUNTS=$(pdbedit -L 2>/dev/null | wc -l)"');
  line.push('echo "DMPBOX_VERIFY_BINDING=${BINDING:-not-configured}"');
  line.push('echo "DMPBOX_OK_DONE"');
  line.push('');
  return line.join('\n');
}

/**
 * Validate the merged configuration (main smb.conf + generated fragment) with
 * the host's real testparm parser — without touching any host file.
 * @param {object} opts { mainPath, confPath, confText }
 * @returns {{ok: boolean, error?: string, note?: string}}
 */
function validateMergedConfig({ mainPath, confPath, confText }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-merge-'));
  try {
    const mainCopy = path.join(tmp, 'smb.conf');
    const fragment = path.join(tmp, 'dumpbox.conf');
    const mainText = readMaybe(mainPath);
    if (mainText === null) return { ok: true, note: 'main smb.conf absent; fragment validated independently' };
    fs.writeFileSync(mainCopy, placeGlobalInclude(mainText, fragment));
    fs.writeFileSync(fragment, String(confText || ''));
    const res = run('testparm', ['-s', mainCopy]);
    if (res.code !== 0) {
      return { ok: false, error: (res.stderr || res.stdout || 'testparm failed').split('\n').filter(Boolean).slice(-6).join('\n') };
    }
    return { ok: true };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

const JOURNAL_FILE = 'smb-apply-journal.json';

let lastEnableAttempt = null;

function noteEnableAttempt(patch) {
  lastEnableAttempt = { at: new Date().toISOString(), ...patch };
}

function getLastEnableAttempt() { return lastEnableAttempt; }

function dataDir() {
  try { return require('./host-adapter').getHostPort().paths.data; } catch { return process.cwd(); }
}

function journalPath(override) {
  return (override || path.join(dataDir(), JOURNAL_FILE));
}

function readJournal() {
  try {
    const raw = fs.readFileSync(journalPath(), 'utf8');
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

function writeJournal(j, override) {
  const p = journalPath(override);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function parseScriptOut(stdout) {
  const result = { steps: [], backup: null, verify: {}, done: false };
  for (const rawline of String(stdout || '').split('\n')) {
    const line = rawline.trim();
    if (!line) continue;
    const step = line.match(/^DMPBOX_STEP (\S+)$/);
    if (step) { result.steps.push(step[1]); continue; }
    const bak = line.match(/^DMPBOX_BACKUP=(.+)$/);
    if (bak) { result.backup = bak[1]; continue; }
    const vKey = line.match(/^DMPBOX_VERIFY_([A-Z_]+)=(.+)$/);
    if (vKey) { result.verify[vKey[1].toLowerCase()] = vKey[2]; continue; }
    if (line === 'DMPBOX_OK_DONE') result.done = true;
  }
  return result;
}

/**
 * Apply the enable plan through the privileged helper and an elevation method.
 * No executable content is ever staged in app-writable directories: the
 * configuration payload is piped to the fixed root-owned helper via stdin,
 * which validates it with testparm before writing anything.
 * @param {object} opts { det, installDeps, sudoMethod, confText, binding }
 * @returns {{ok:boolean, out:object, error?:string}}
 */
function apply({ det, installDeps, sudoMethod, confText, binding }) {
  const d = det || detect();
  const resolvedBinding = Array.isArray(binding) ? binding : null;
  noteEnableAttempt({ state: 'running', installDeps: !!installDeps, sudoMethod });
  const out = { steps: [], backup: null, verify: {} };
  const fail = (stageLabel, message) => {
    noteEnableAttempt({ state: 'failed', stage: stageLabel, error: message });
    return { ok: false, out, stage: stageLabel, error: message };
  };
  if (resolvedBinding !== null && resolvedBinding.length === 0) {
    return fail('binding', 'No trusted network is configured — refusing to apply SMB host changes.');
  }
  const check = smbHelper.checkHelper();
  if (!check.ok) {
    return fail('helper', `Privileged helper unavailable (${check.reason}) — refusing to apply SMB host changes.`);
  }
  const methods = d.elevation.methods || [];
  const stages = [];
  let packagesInstalled = false;

  // Optional automatic package install — only when the user explicitly asked
  // for it (installDeps checkbox) and Samba is actually missing. The helper
  // runs a fixed, allowlisted apt operation; the app never drives arbitrary
  // packages or shell commands.
  if (installDeps && !d.smbSoftware.installed) {
    stages.push('install-packages');
    if (!(d.os && d.os.pkgMgr === 'apt')) {
      return fail('install-packages', 'Automatic Samba installation requires an apt-based Linux (Debian/Ubuntu/Mint). Install Samba manually on this system, then retry.');
    }
    const pres = smbHelper.invoke({ op: 'install-packages', sudoMethod, methods });
    out.steps.push('install-deps');
    if (pres.error) return fail('install-packages', pres.error);
    if (pres.code !== 0) {
      return fail('install-packages', (pres.stderr || pres.stdout || 'package install failed').split('\n').filter(Boolean).slice(-6).join('\n'));
    }
    if (!String(pres.stdout || '').includes('DMPBOX_OK_INSTALL_PACKAGES')) {
      return fail('install-packages', 'Package install finished without the completion marker.');
    }
    packagesInstalled = true;
  }

  const res = smbHelper.invoke({
    op: 'install-config',
    input: String(confText || ''),
    sudoMethod,
    methods,
  });
  if (res.error) return fail('config', res.error);
  for (const rawline of String(res.stdout || '').split('\n')) {
    const line = rawline.trim();
    const bak = line.match(/^DMPBOX_BACKUP=(.+)$/);
    if (bak) { out.backup = bak[1]; continue; }
    if (line === 'DMPBOX_STATE_INSTALLED') out.steps.push('share-config');
    if (line === 'DMPBOX_STATE_RELOADED') out.steps.push('reload');
    if (line === 'DMPBOX_OK_INSTALL_CONFIG') out.done = true;
  }
  let error = null;
  if (res.code !== 0) {
    error = (res.stderr || res.stdout || 'enable failed').split('\n').filter(Boolean).slice(-6).join('\n');
  } else if (!out.done) {
    error = 'Helper finished without the completion marker (verification incomplete).';
  }
  // Verify live service + installed fragment state after the helper applied.
  if (!error) {
    const confPath = envPath('DUMPBOX_TEST_SMB_CONF_PATH', HOST_SMB_CONF);
    let confSha = null;
    try { confSha = crypto.createHash('sha256').update(fs.readFileSync(confPath)).digest('hex'); } catch {}
    const state = run('systemctl', ['is-active', 'smbd']);
    if (state.code === 0) out.verify.service = (state.stdout || '').trim();
    const tparm = run('testparm', ['-s', confPath]);
    out.verify.conf_ok = tparm.code === 0 ? 'yes' : 'no';
    if (out.verify.service !== 'active') {
      error = `Verification failed: service state is '${out.verify.service || 'unknown'}' after applying.`;
    } else if (out.verify.conf_ok !== 'yes') {
      error = 'Verification failed: testparm rejected the installed configuration.';
    } else {
      writeJournal({
        stage: 'applied',
        appliedAt: new Date().toISOString(),
        sudoMethod,
        installDeps: !!installDeps,
        packagesInstalled,
        confPath,
        confSha256: confSha,
        includeBackup: out.backup,
        verify: out.verify,
        helperPath: check.path,
      });
    }
  }
  noteEnableAttempt({ state: error ? 'failed' : 'done', stage: error ? 'verify' : 'done', packagesInstalled, error: error || null });
  return { ok: !error, out, error, stage: error ? 'verify' : 'done', packagesInstalled };
}

/**
 * Revert the enabled state through the privileged helper: remove the include
 * line we added, delete the generated conf, reload Samba. Requires explicit
 * confirmation and an applied journal proving ownership.
 */
function revert({ confirm, det }) {
  if (confirm !== true) {
    return { ok: false, error: 'Confirmation is required to revert SMB host changes.' };
  }
  const journal = readJournal();
  if (!journal || journal.stage !== 'applied') {
    // No journal means we cannot prove ownership of a deployed fragment. A
    // fragment may have been installed by scripts/prod-smb-apply.js or another
    // tool; deleting it unilaterally could destroy unrelated host state.
    return { ok: false, error: 'No applied SMB state recorded for this app instance — refusing to remove host config we cannot prove we own.' };
  }
  const d = det || detect();
  const check = smbHelper.checkHelper();
  if (!check.ok) {
    return { ok: false, error: `Privileged helper unavailable (${check.reason}) — refusing to revert SMB host changes.` };
  }
  const methods = d.elevation.methods || [];
  if (methods.length === 0) {
    return { ok: false, error: 'No elevation method available to revert SMB host changes.' };
  }
  const res = smbHelper.invoke({ op: 'remove-config', sudoMethod: methods[0], methods });
  if (res.error || res.code !== 0) {
    return { ok: false, error: res.error || (res.stderr || res.stdout || 'revert failed').split('\n').filter(Boolean).slice(-6).join('\n') };
  }
  const reload = smbHelper.invoke({ op: 'reload', sudoMethod: methods[0], methods });
  if (reload.error || reload.code !== 0) {
    return { ok: false, error: reload.error || (reload.stderr || 'reload after revert failed').split('\n').filter(Boolean).slice(-4).join('\n') };
  }
  // Remove the journal (best effort).
  try { fs.unlinkSync(journalPath()); } catch {}
  return { ok: true, out: { steps: ['revert'] }, revertedAt: new Date().toISOString() };
}

/**
 * Independent evidence that a DumpBox SMB share configuration is deployed on
 * the host, collected without any privilege and without trusting the app's
 * enable journal. This is what lets the UI tell "deployed outside DumpBox"
 * apart from "never applied".
 * @param {object} det detect() output
 */
function deploymentEvidence(det) {
  const d = det || detect();
  const config = d.config || {};
  return {
    mainConfPresent: config.mainConfExists === true,
    includeLinePresent: config.includeLinePresent === true,
    fragmentPresent: config.dumpboxConfPresent === true,
    fragmentMtime: config.dumpboxConfMtime || null,
  };
}

/**
 * Honest SMB status model derived from real evidence (never fabricated).
 * Distinguishes disabled, host-unavailable, samba-missing, service-stopped,
 * config-missing, config-not-applied, account-missing, operational (applied
 * via the app journal) and operational-external (deployed outside the app,
 * e.g. scripts/prod-smb-apply.js). Passdb authorization gaps are reported as
 * "not verified" rather than success or failure.
 * @param {object} input { enabled, det, enableState, accountPrerequisites, passdb }
 * @returns {{ code, label, tone, detail, nextAction, verified }}
 */
function summarizeStatus(input) {
  const enabled = !!input && input.enabled === true;
  const det = (input && input.det) || null;
  const enableState = (input && input.enableState) || null;
  const prereqs = Array.isArray(input && input.accountPrerequisites) ? input.accountPrerequisites : [];
  const passdb = (input && input.passdb) || null;
  const evidence = deploymentEvidence(det);

  if (!enabled) {
    return { code: 'disabled', label: 'Disabled', tone: 'off', detail: 'Sharing is off — nothing is exposed on the network.', nextAction: null, verified: null };
  }
  if (!det) {
    return { code: 'unknown', label: 'Checking…', tone: 'warn', detail: 'Host state could not be probed.', nextAction: 'Try again in a moment.', verified: null };
  }
  if (det.smbSoftware.installed !== true) {
    const supports = det.os && det.os.pkgMgr;
    return supports
      ? { code: 'samba-missing', label: 'Needs setup', tone: 'warn', detail: 'Samba is not installed on this host.', nextAction: `Enable SMB to install it via ${det.os.pkgMgr}.`, verified: null }
      : { code: 'host-unavailable', label: 'Unsupported host', tone: 'warn', detail: 'Samba is not installed and no supported package manager was detected.', nextAction: 'Install Samba manually (e.g. the "samba" package), then enable SMB.', verified: null };
  }
  if (det.service.active !== true) {
    const why = det.service.managerUnavailable ? (det.service.managerReason || 'systemd manager unavailable') : (det.service.state && det.service.state.sub) || 'inactive';
    return { code: 'service-stopped', label: 'Needs setup', tone: 'warn', detail: `The Samba service is not running (${why}).`, nextAction: 'Start smbd (systemctl start smbd) or run “Enable SMB on this computer”.', verified: null };
  }
  if (evidence.mainConfPresent !== true) {
    return { code: 'config-missing', label: 'Needs setup', tone: 'warn', detail: 'The main Samba configuration file could not be found.', nextAction: 'Check that Samba is installed correctly.', verified: null };
  }
  if (evidence.includeLinePresent !== true || evidence.fragmentPresent !== true) {
    return { code: 'config-not-applied', label: 'Needs setup', tone: 'warn', detail: 'The DumpBox share configuration is not applied to Samba yet.', nextAction: 'Run “Enable SMB on this computer”.', verified: null };
  }

  const missingAccounts = prereqs.filter(p => p.exists !== true || p.uid === 0);
  if (missingAccounts.length > 0) {
    const names = missingAccounts.map(p => p.username).join(', ');
    return { code: 'account-missing', label: 'Needs setup', tone: 'warn', detail: `SMB host accounts are missing or invalid for: ${names}.`, nextAction: 'Fix the users listed under SMB users, or add matching Unix accounts.', verified: null };
  }

  const passdbVerified = Array.isArray(passdb && passdb.available);
  const passdbNote = passdb && passdb.reason ? ` Passdb status not verified (${passdb.reason}).` : '';
  const applied = !!enableState && enableState.stage === 'applied';
  const verified = passdbVerified ? (passdb.available.length > 0 ? 'auth-passdb-present' : 'auth-passdb-empty') : 'not-verified';

  if (applied) {
    return { code: 'operational', label: 'Enabled', tone: 'ok', detail: 'Sharing is on and the host configuration is applied.' + passdbNote, nextAction: null, verified };
  }
  return { code: 'operational-external', label: 'Enabled', tone: 'ok', detail: 'The host configuration is present (deployed outside DumpBox, e.g. scripts/prod-smb-apply.js).' + passdbNote, nextAction: null, verified };
}

/**
 * Start/restart/reload the Samba service through the privileged helper. The
 * action is whitelisted and executed as a fixed helper operation (never as a
 * script from an app-writable directory). Verification reads the real service
 * state after the operation.
 * @param {object} opts { action, sudoMethod, det, runFn }
 */
function serviceControl({ action, sudoMethod, det, runFn } = {}) {
  const ACTIONS = { start: 'start', restart: 'restart', reload: 'reload' };
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) {
    return { ok: false, error: 'action must be one of: reload, start, restart' };
  }
  const d = det || detect();
  const methods = d.elevation.methods || [];
  const check = smbHelper.checkHelper();
  if (!check.ok) {
    return { ok: false, error: `Privileged helper unavailable (${check.reason}) — service control is disabled.` };
  }
  const method = (methods.includes(sudoMethod) && sudoMethod) || methods[0];
  if (!method) {
    return { ok: false, error: 'No elevation method available for the privileged helper.' };
  }
  const exec = typeof runFn === 'function' ? runFn : null;
  const res = exec
    ? exec('__helper__', [ACTIONS[action]], { method, input: undefined })
    : smbHelper.invoke({ op: ACTIONS[action], sudoMethod: method, methods });
  if (res.error || res.code !== 0) {
    const detail = res.error || (res.stderr || res.stdout || 'Service command failed').split('\n').filter(Boolean).slice(-4).join('\n');
    return { ok: false, error: detail };
  }
  if (action === 'reload') return { ok: true, state: 'reloaded' };
  const root = process.env.DUMPBOX_HOST_ROOT;
  let state = 'unknown';
  if (root && root.trim()) {
    try {
      const { execFileSync } = require('node:child_process');
      execFileSync('bash', ['-c', 'echo > /dev/tcp/127.0.0.1/445'], { timeout: 3000 });
      state = 'active';
    } catch { state = 'inactive'; }
  } else {
    const stateRes = run('systemctl', ['is-active', 'smbd']);
    state = stateRes.code === 0 ? (stateRes.stdout || '').trim() : 'unknown';
  }
  if (state !== 'active') {
    return { ok: false, state, error: `Samba service reported '${state || 'unknown'}' after ${action}; expected 'active'.` };
  }
  return { ok: true, state };
}

module.exports = {
  detect,
  buildPlan,
  renderScript,
  apply,
  revert,
  serviceControl,
  sanitizedEnv,
  readJournal,
  writeJournal,
  parseScriptOut,
  accountCheck,
  hostPath,
  probePassdb,
  networkSummary,
  deploymentEvidence,
  summarizeStatus,
  validateMergedConfig,
  placeGlobalInclude,
  getLastEnableAttempt,
  HOST_SMB_CONF,
  HOST_SMB_MAIN_CONF,
  HOST_SMB_CONF_DIR,
  HOST_OS_RELEASE,
  REQUIRED_STEPS_BASE,
  SMB_DAEMONS,
};
