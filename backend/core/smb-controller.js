'use strict';

/**
 * SMB controller — DumpBox manages the configuration and credential model for
 * a host Samba service. This module is read/validate/persist only:
 * host provisioning (package install, service enable, pdbedit) is generated as
 * reviewable commands and executed only after explicit host approval.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildPerUserSmbConf,
  normalizeInterfaces,
  isSafeSharedFolderPath,
  shareNameForFolder,
  SMB_SHARE_NAME_DEFAULT,
  SMB_DEFAULT_INTERFACES,
  SMB_MAX_INTERFACES,
  SMB_USERNAME_RE
} = require('./smb-config');

const SMB_DAEMONS = process.env.DUMPBOX_HOST_ROOT
  ? [process.env.DUMPBOX_HOST_ROOT + '/usr/sbin/smbd', process.env.DUMPBOX_HOST_ROOT + '/usr/local/sbin/smbd', process.env.DUMPBOX_HOST_ROOT + '/usr/bin/smbd']
  : ['/usr/sbin/smbd', '/usr/local/sbin/smbd', '/usr/bin/smbd'];
const TESTPARM_BINARIES = ['/usr/sbin/testparm', '/usr/bin/testparm', '/usr/local/sbin/testparm'];

function smbViewRoot() {
  if (process.env.DUMPBOX_SMB_VIRTUAL_NAMES !== '1') return null;
  const root = process.env.DUMPBOX_SMB_VIEW_ROOT;
  return root && path.isAbsolute(root) ? root : null;
}

function settings() {
  const s = require('./server-settings').get();
  let interfaces = SMB_DEFAULT_INTERFACES;
  if (Array.isArray(s.smbInterfaces) && s.smbInterfaces.length > 0) {
    interfaces = s.smbInterfaces;
  } else {
    // Dynamic default (also migrates legacy empty-list records): loopback +
    // LAN + Tailscale when present, never public. An explicitly empty list is
    // never passed through to Samba as an unsafe wildcard binding.
    const smbConfig = require('./smb-config');
    const hostInterfaces = require('./smb-enable').detect().networks.hostInterfaces;
    const resolved = smbConfig.defaultTrustedBinding(hostInterfaces);
    interfaces = resolved.binding;
  }
  return {
    enabled: s.smbEnabled === true,
    interfaces,
    shareName: typeof s.smbShareName === 'string' && s.smbShareName ? s.smbShareName : SMB_SHARE_NAME_DEFAULT,
    description: typeof s.smbShareDescription === 'string' && s.smbShareDescription ? s.smbShareDescription : null,
    users: Array.isArray(s.smbUsers) ? s.smbUsers : [],
    revocations: Array.isArray(s.smbPendingRevocations) ? s.smbPendingRevocations : [],
    sharedFolders: Array.isArray(s.smbSharedFolders) ? s.smbSharedFolders : [],
    onboardingCompleted: s.smbOnboardingCompleted === true
  };
}

function hostProbe() {
  try {
    const det = require('./smb-enable').detect();
    const installed = det.smbSoftware.installed === true;
    return {
      installed,
      status: installed ? 'installed' : 'not-installed',
      version: det.smbSoftware.version || null,
      serviceStatus: det.service.active === true ? 'active' : (det.service.active === false ? 'inactive' : 'unknown'),
      serviceDetail: det.service.state || null,
      managerUnavailable: det.service.managerUnavailable === true,
      managerReason: det.service.managerReason || null,
      probeError: null,
    };
  } catch (error) {
    return { installed: false, status: 'unknown', serviceStatus: 'unknown', probeError: error.message };
  }
}

function findSmbd() {
  for (const candidate of SMB_DAEMONS) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch {}
  }
  return null;
}

function lanAddressHints() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(iface => iface && !iface.internal && iface.family === 'IPv4')
    .map(iface => iface.address)
    .filter(Boolean);
}

const ownership = require('./storage-ownership');

function describeUsers(db) {
  let accounts = [];
  try {
    accounts = db ? db.prepare('SELECT id, username, enabled FROM users ORDER BY username').all() : [];
  } catch {}
  const byUsername = new Map(accounts.map(row => [row.username, row]));
  const allConfigured = settings().users.filter(user => typeof user.username === 'string');
  return {
    accounts: accounts.map(row => row.username),
    configured: allConfigured
      .filter(user => byUsername.has(user.username) && byUsername.get(user.username).enabled === 1)
      .map(user => ({ username: user.username, createdAt: user.createdAt })),
    disabled: allConfigured
      .filter(user => byUsername.has(user.username) && byUsername.get(user.username).enabled !== 1)
      .map(user => user.username),
    unknown: allConfigured.filter(user => !byUsername.has(user.username)).map(user => user.username)
  };
}

/**
 * Map configured SMB accounts to their private storage subtrees.
 * Only existing, enabled accounts are returned; anything else fails closed.
 * @returns {Array<{username: string, userId: number, shareName: string, path: string}>}
 */
function smbSharesForUsers(db, activeRoot) {
  const cfg = settings();
  const accounts = [];
  try {
    const rows = db ? db.prepare('SELECT id, username, enabled FROM users ORDER BY username').all() : [];
    const byUsername = new Map(rows.map(row => [row.username, row]));
    for (const user of cfg.users) {
      const account = byUsername.get(user.username);
      if (!account || account.enabled !== 1) continue; // fail closed: unknown/disabled users get no share
      if (typeof activeRoot !== 'string' || !path.isAbsolute(activeRoot)) continue;
      const acct = require('./smb-enable').accountCheck([user.username])[0];
      const unixUsername = (acct && acct.unixUsername) || user.username;
      accounts.push({
        username: unixUsername,
        userId: account.id,
        shareName: `${cfg.shareName}-${unixUsername}`,
        path: path.join(activeRoot, ownership.ownerSegment(account.id))
      });
    }
  } catch {}
  return accounts;
}

/**
 * The administrator whose storage tree hosts extra shared folders. Shared
 * folders are always inside this account's FILES root, never a host path.
 */
function adminAccount(db) {
  try {
    return db.prepare("SELECT id, username FROM users WHERE role='ADMIN' AND enabled=1 ORDER BY id LIMIT 1").get() || null;
  } catch {
    return null;
  }
}

function adminTreeRoot(db, activeRoot) {
  const admin = adminAccount(db);
  if (!admin) return { ok: false, error: 'No enabled administrator account is available to host shared folders.' };
  if (typeof activeRoot !== 'string' || !path.isAbsolute(activeRoot)) {
    return { ok: false, error: 'The storage root is not configured.' };
  }
  return { ok: true, admin, root: path.join(activeRoot, ownership.ownerSegment(admin.id), ownership.SMB_TOP_FILES) };
}

function isDirectoryNoSymlink(target) {
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return true;
  } catch {
    return false;
  }
}

function insideRoot(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
}

/**
 * Resolve the configured shared folders to concrete Samba shares. Fails closed:
 * only folders that are real directories inside the administrator's FILES root
 * and whose real path stays inside that root are emitted.
 */
function resolveSharedFolderShares(db, activeRoot) {
  const cfg = settings();
  const base = adminTreeRoot(db, activeRoot);
  if (!base.ok) return [];
  const used = new Set(smbSharesForUsers(db, activeRoot).map(share => share.shareName.toLowerCase()));
  const result = [];
  for (const entry of cfg.sharedFolders) {
    if (!isSafeSharedFolderPath(entry.path)) continue;
    const target = path.join(base.root, ...entry.path.split('/'));
    if (!insideRoot(base.root, target)) continue;
    let exists = isDirectoryNoSymlink(target);
    if (exists) {
      try {
        const realRoot = fs.realpathSync(base.root);
        const realTarget = fs.realpathSync(target);
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) exists = false;
      } catch {
        exists = false;
      }
    }
    const stem = shareNameForFolder(cfg.shareName, entry.path).slice(0, 32).replace(/-+$/, '');
    let shareName = stem;
    let counter = 2;
    while (used.has(shareName.toLowerCase())) {
      const suffix = `-${counter++}`;
      shareName = stem.slice(0, 32 - suffix.length).replace(/-+$/, '') + suffix;
    }
    used.add(shareName.toLowerCase());
    result.push({
      path: entry.path,
      shareName,
      readOnly: entry.readOnly === true,
      target,
      exists,
      owner: base.admin.username,
    });
  }
  return result;
}

/**
 * One generator for every Samba configuration the app writes or previews.
 * @returns {{ text: string, error?: string, shares?: Array, shared?: Array, skipped?: Array, runUser?: string }}
 */
function buildConfText(db, activeRoot, overrides = {}) {
  const cfg = settings();
  const shares = smbSharesForUsers(db, activeRoot);
  const passwdPath = process.env.DUMPBOX_TEST_PASSWD_PATH || require('./smb-enable').hostPath('/etc/passwd');
  const resolveRun = require('./smb-account').resolveSambaRunAccount;

  // Resolve the forced Unix account per SMB user. Each share is rooted at
  // storage/active/u<id>, so its force-user must be the account that owns
  // that subtree. Any failure aborts generation (fail closed, no fallback).
  const servers = [];
  for (const share of shares) {
    const run = resolveRun({ configuredUsername: share.username, userId: share.userId, activeRoot, passwdPath });
    if (!run.ok) {
      return { text: '', error: run.error, shares, shared: [], skipped: [], runUser: null };
    }
    servers.push({ username: share.username, userId: share.userId, runUser: run.username });
  }

  const resolved = resolveSharedFolderShares(db, activeRoot);
  const shared = resolved.filter(entry => entry.exists);
  const skipped = resolved.filter(entry => !entry.exists);
  const validUsers = shares.map(share => share.username);

  // Shared folders live inside the administrator's tree; their forced account
  // is the admin's Unix account (validated against that subtree).
  let sharedFolders = [];
  if (validUsers.length > 0 && shared.length > 0) {
    const admin = adminTreeRoot(db, activeRoot);
    if (!admin.ok) {
      return { text: '', error: admin.error, shares, shared, skipped, runUser: null };
    }
    const acct = require('./smb-enable').accountCheck([admin.admin.username])[0];
    const adminUnix = (acct && acct.unixUsername) || admin.admin.username;
    const run = resolveRun({ configuredUsername: adminUnix, userId: admin.admin.id, activeRoot, passwdPath });
    if (!run.ok) {
      return { text: '', error: run.error, shares, shared, skipped, runUser: null };
    }
    sharedFolders = shared.map(entry => ({
      name: entry.shareName,
      path: entry.target,
      readOnly: entry.readOnly,
      comment: `${entry.path} (DumpBox shared folder)`,
      validUsers,
      runUser: run.username,
    }));
  }

  const built = buildPerUserSmbConf({
    sharePath: activeRoot,
    viewRoot: smbViewRoot(),
    shareNameBase: overrides.shareName || cfg.shareName,
    interfaces: overrides.interfaces || cfg.interfaces,
    runUser: overrides.runUser || (servers[0] && servers[0].runUser) || '',
    servers,
    serverString: overrides.serverString || cfg.description || 'DumpBox NAS',
    sharedFolders,
  });
  return { ...built, shares, shared, skipped, runUser: (servers[0] && servers[0].runUser) || null };
}

/**
 * One level of the administrator's real storage tree, with share markers.
 * Filesystem-backed so renames/deletes made over SMB show up immediately.
 */
function folderTree(db, activeRoot, options = {}) {
  const base = adminTreeRoot(db, activeRoot);
  if (!base.ok) return { error: base.error, code: 'no-admin', entries: [] };
  const cfg = settings();
  const rel = String(options.path || '').replace(/^\/+|\/+$/g, '');
  if (rel !== '' && !isSafeSharedFolderPath(rel)) return { error: 'Invalid folder path', code: 'invalid-path', entries: [] };
  const target = rel === '' ? base.root : path.join(base.root, ...rel.split('/'));
  if (!insideRoot(base.root, target)) return { error: 'Folder is outside the permitted storage root', code: 'forbidden', entries: [] };
  const notes = [];
  const shared = resolveSharedFolderShares(db, activeRoot);
  const sharedByPath = new Map(shared.map(entry => [entry.path.toLowerCase(), entry]));
  const ownShare = smbSharesForUsers(db, activeRoot).find(share => share.userId === base.admin.id);

  let names = [];
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { error: 'Not a directory', code: 'forbidden', entries: [] };
    }
    const realRoot = fs.realpathSync(base.root);
    const realTarget = fs.realpathSync(target);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      return { error: 'Folder is outside the permitted storage root', code: 'forbidden', entries: [] };
    }
    names = fs.readdirSync(target).filter(name => !name.startsWith('.'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (rel === '') {
        notes.push('This account has no storage folder yet. It is created on first use.');
        names = [];
      } else {
        return { error: 'Folder no longer exists', code: 'not-found', entries: [] };
      }
    } else {
      return { error: 'This folder could not be read', code: 'unreadable', entries: [] };
    }
  }

  const entries = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    const childRel = rel === '' ? name : `${rel}/${name}`;
    const childAbs = path.join(target, name);
    if (!isDirectoryNoSymlink(childAbs)) continue;
    const marker = sharedByPath.get(childRel.toLowerCase());
    entries.push({
      name,
      path: childRel,
      shared: !!marker,
      shareName: marker ? marker.shareName : null,
      previewShareName: marker ? marker.shareName : shareNameForFolder(cfg.shareName, childRel),
      readOnly: marker ? marker.readOnly : null,
    });
  }

  return {
    path: rel,
    parent: rel === '' ? null : rel.split('/').slice(0, -1).join('/'),
    owner: { username: base.admin.username, shareName: ownShare ? ownShare.shareName : `${cfg.shareName}-${base.admin.username}` },
    root: {
      path: '',
      label: 'Entire storage (own account)',
      shared: true,
      shareName: ownShare ? ownShare.shareName : `${cfg.shareName}-${base.admin.username}`,
    },
    users: smbSharesForUsers(db, activeRoot).map(share => share.username),
    entries,
    shared,
    notes,
  };
}

let lastHealth = null;

function findTestparm() {
  for (const candidate of TESTPARM_BINARIES) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch {}
  }
  return null;
}

/** Which of the SMB listener ports are actually listening (no root needed). */
function listenerPorts() {
  const open = { 445: [], 139: [] };
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4 || parts[3] !== '0A') continue;
      const port = parseInt(String(parts[1] || '').split(':')[1], 16);
      if (open[port]) open[port].push(parts[1]);
    }
  }
  return open;
}

/**
 * On-demand health check. Each entry is derived from real evidence; anything
 * that needs root and is unavailable is reported as skipped, not as success.
 */
function health({ db, activeRoot } = {}) {
  const cfg = settings();
  const checks = [];
  const push = (id, label, status, detail) => checks.push({ id, label, status, detail });

  let det = null;
  try { det = require('./smb-enable').detect(); } catch (error) { push('host', 'Host detection', 'fail', error.message); }

  if (det) {
    push('samba', 'Samba software', det.smbSoftware.installed ? 'ok' : 'fail',
      det.smbSoftware.installed ? `Installed${det.smbSoftware.version ? ` (${det.smbSoftware.version})` : ''}` : 'Samba is not installed on this host');
    const service = det.service || {};
    push('service', 'Samba service', service.active ? 'ok' : (service.managerUnavailable ? 'warn' : 'fail'),
      service.active ? 'smbd is running' : (service.managerUnavailable ? (service.managerReason || 'Service manager unavailable') : `smbd is ${service.state && service.state.sub ? service.state.sub : 'not running'}`));
    const binding = require('./smb-config').resolveTrustedBinding(cfg.interfaces, det.networks.hostInterfaces);
    push('binding', 'Trusted network binding', binding.ok ? (binding.warnings.length ? 'warn' : 'ok') : 'fail',
      binding.ok ? binding.binding.join(', ') + (binding.warnings.length ? ` — ${binding.warnings.join('; ')}` : '') : binding.error);
  }

  let treeBase = null;
  try { treeBase = adminTreeRoot(db, activeRoot); } catch (error) { treeBase = { ok: false, error: error.message }; }
  push('account-tree', 'Shared-folder owner tree', treeBase.ok ? 'ok' : 'fail',
    treeBase.ok ? `${treeBase.admin.username} → ${treeBase.root}` : treeBase.error);

  const users = describeUsers(db);
  const accts = require('./smb-enable').accountCheck(users.configured.map(user => user.username));
  const badAccts = accts.filter(account => !account.exists || account.uid === 0);
  push('accounts', 'SMB accounts', users.configured.length === 0 ? 'warn' : (badAccts.length ? 'fail' : 'ok'),
    users.configured.length === 0
      ? 'No SMB users are configured yet'
      : (badAccts.length ? `Missing or invalid Unix account for: ${badAccts.map(a => a.username).join(', ')}` : `${users.configured.length} configured`));

  const passdb = require('./smb-enable').probePassdb();
  push('passdb', 'Samba password database', Array.isArray(passdb.available) ? 'ok' : 'skip',
    Array.isArray(passdb.available) ? `${passdb.available.length} host account(s)` : `Not verified (${passdb.reason || 'requires elevated privileges'})`);

  const passwdPath = process.env.DUMPBOX_TEST_PASSWD_PATH || require('./smb-enable').hostPath('/etc/passwd');
  const firstShare = smbSharesForUsers(db, activeRoot)[0];
  const run = firstShare
    ? require('./smb-account').resolveSambaRunAccount({ configuredUsername: firstShare.username, userId: firstShare.userId, activeRoot, passwdPath })
    : { ok: false, error: 'No SMB user is configured' };
  push('run-user', 'Samba run user', run.ok ? 'ok' : 'warn', run.ok ? run.username : (run.error || 'No servable storage owner found'));

  const built = buildConfText(db, activeRoot);
  push('config', 'Configuration generation', built.error ? 'fail' : 'ok', built.error || `${(built.shares || []).length} account share(s), ${(built.shared || []).length} extra folder share(s)`);
  if (built.skipped && built.skipped.length > 0) {
    push('shared-folders', 'Extra shared folders', 'warn', `Missing on disk: ${built.skipped.map(entry => entry.path).join(', ')}`);
  }

  const testparm = findTestparm();
  if (built.error) {
    push('syntax', 'Samba syntax check', 'skip', 'Skipped because configuration generation failed');
  } else if (!testparm) {
    push('syntax', 'Samba syntax check', 'skip', 'testparm is not installed on this host');
  } else {
    let dir = null;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-conf-'));
      const file = path.join(dir, 'smb.conf');
      fs.writeFileSync(file, built.text, { mode: 0o600 });
      const result = require('node:child_process').spawnSync(testparm, ['-s', file], { encoding: 'utf8', timeout: 15000 });
      const okSyntax = result.status === 0;
      push('syntax', 'Samba syntax check', okSyntax ? 'ok' : 'fail', okSyntax ? 'testparm accepted the generated configuration' : String(result.stderr || result.stdout || 'testparm rejected the configuration').trim().slice(0, 300));
    } catch (error) {
      push('syntax', 'Samba syntax check', 'warn', error.message);
    } finally {
      if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
    }
  }

  const ports = listenerPorts();
  const listening = ports[445].length + ports[139].length;
  push('listener', 'Network listener', listening > 0 ? 'ok' : (det && det.smbSoftware.installed ? 'warn' : 'skip'),
    ports[445].length ? `SMB over TCP 445 listening (${ports[445].length})` : (ports[139].length ? 'Only NetBIOS 139 is listening; SMB over 445 is off' : 'No SMB listener is visible from this process'));

  push('encryption', 'Encryption policy', 'ok', 'SMB encryption is required; older clients must support SMB3 encryption');

  const report = {
    checkedAt: new Date().toISOString(),
    ok: checks.every(check => check.status !== 'fail'),
    checks,
  };
  lastHealth = report;
  return report;
}

function pendingProvisionCommands(db, activeRoot) {
  const cfg = settings();
  const host = hostProbe();
  const commands = [];
  if (!host.installed) {
    commands.push('# Samba is not installed on this host. Install it first, e.g.:');
    commands.push('sudo apt-get install -y samba  # Debian/Ubuntu; other platforms: install the samba package natively');
  }
  const smbd = findSmbd();
  if (!smbd && host.installed) commands.push('# smbd not found on PATH after install; verify with: which smbd');
  const users = describeUsers(db).configured;
  const accts = new Map(require('./smb-enable').accountCheck(users.map(u => u.username)).map(a => [a.username, a]));
  for (const user of users) {
    const info = accts.get(user.username);
    if (!info || !info.exists || info.uid === 0) {
      commands.push(`# Skipping "${user.username}": no valid non-root Unix account exists on this host (Samba requires one).`);
      continue;
    }
    const unixUsername = info.unixUsername || user.username;
    commands.push(`# Set the dedicated DumpBox SMB password for "${unixUsername}" (different from the DumpBox login password).`);
    commands.push('# The password is read from the terminal once and never stored or exposed on the command line.');
    commands.push(`read -r -s SMB_PW; printf '%s\\n%s\\n' "$SMB_PW" "$SMB_PW" | sudo smbpasswd -a -s ${unixUsername}; unset SMB_PW`);
  }
  const revocations = cfg.revocations;
  for (const entry of revocations) {
    commands.push(`# Revoke SMB access for removed account "${entry.username}" (${entry.reason}).`);
    commands.push(`sudo smbpasswd -x ${entry.username}`);
  }
  const shares = smbSharesForUsers(db, activeRoot);
  const built = buildConfText(db, activeRoot);
  if (built.error) {
    commands.push(`# Could not generate the SMB share configuration: ${built.error}`);
    commands.push('# No share definition was written. Fix the SMB settings and retry.');
    return commands;
  }
  if (shares.length === 0) {
    commands.push('# No enabled DumpBox accounts are configured for SMB yet; no per-user shares will be created.');
  }
  commands.push('# Install the share definition (generated by DumpBox):');
  commands.push(`sudo tee /etc/samba/smb.conf.d/dumpbox.conf >/dev/null <<'DUMPBOX_EOF'`);
  commands.push(built.text.trimEnd());
  commands.push('DUMPBOX_EOF');
  commands.push('# Make the main smb.conf include that file inside [global] (backup first), then reload:');
  commands.push('sudo systemctl reload smbd');
  commands.push('# Verify (read-only):');
  commands.push('sudo pdbedit -L');
  commands.push('sudo testparm -s 2>/dev/null | grep -A4 "\\[dumpbox\\]" | head -20');
  return commands;
}

function status({ db, activeRoot } = {}) {
  const cfg = settings();
  const host = hostProbe();
  const users = describeUsers(db);
  const addressHints = lanAddressHints();
  const provisioned = false; // Never claim provisioned without a host-verified provisioning step.
  let enableState = null;
  try { enableState = require('./smb-enable').readJournal(); } catch {}
  let accountPrerequisites = [];
  let passdb = null;
  let binding = null;
  try {
    const det = require('./smb-enable').detect();
    const accts = require('./smb-enable').accountCheck(users.configured.map(u => u.username));
    passdb = require('./smb-enable').probePassdb();
    accountPrerequisites = accts.map(a => ({
      username: a.username,
      unixUsername: a.unixUsername,
      exists: a.exists,
      uid: a.uid,
      passdbPresent: Array.isArray(passdb.available) ? passdb.available.includes(a.unixUsername || a.username) : null,
      passdbReason: passdb.reason,
    }));
    binding = require('./smb-config').resolveTrustedBinding(cfg.interfaces, det.networks.hostInterfaces);
  } catch {}
  const smbEnable = require('./smb-enable');
  const status = smbEnable.summarizeStatus({
    enabled: cfg.enabled,
    det: (() => { try { return smbEnable.detect(); } catch { return null; } })(),
    enableState,
    accountPrerequisites,
    passdb,
  });
  return {
    configured: true,
    enabled: cfg.enabled,
    provisioned,
    shareName: cfg.shareName,
    description: cfg.description,
    sharePath: activeRoot || null,
    interfaces: cfg.interfaces,
    users,
    host,
    addressHints,
    revocations: cfg.revocations,
    shares: smbSharesForUsers(db, activeRoot),
    sharedFolders: resolveSharedFolderShares(db, activeRoot),
    sharedFolderOwner: (() => { try { const base = adminTreeRoot(db, activeRoot); return base.ok ? base.admin.username : null; } catch { return null; } })(),
    health: lastHealth,
    pendingCommands: cfg.enabled ? pendingProvisionCommands(db, activeRoot) : [],
    enableState,
    status,
    accountPrerequisites,
    onboardingCompleted: cfg.onboardingCompleted,
    binding: binding ? { ok: binding.ok, warnings: binding.warnings, error: binding.error } : null,
  };
}

/**
 * Validate a configuration change. Shared folders are checked against the
 * administrator's real tree so a typo fails here, before anything is written.
 */
function validateConfigPatch(patch, { db, activeRoot, hostInterfaces = [], body = null } = {}) {
  const next = {};
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') return { error: 'enabled must be a boolean' };
    next.enabled = patch.enabled;
  }
  if (patch.interfaces !== undefined) {
    const { interfaces, error } = normalizeInterfaces(patch.interfaces);
    if (error) return { error };
    next.interfaces = interfaces;
    const check = require('./smb-config').assertPublicBindingConfirmation(interfaces, body, hostInterfaces);
    if (!check.ok) return check;
  }
  if (patch.shareName !== undefined) {
    const name = String(patch.shareName).trim();
    if (!/^[A-Za-z0-9_ -]{1,32}$/.test(name)) return { error: 'Share name may contain letters, numbers, spaces, underscores and dashes (max 32)' };
    next.shareName = name;
  }
  if (patch.description !== undefined) {
    if (patch.description === null) {
      next.description = null;
    } else {
      const text = String(patch.description).trim();
      if (text.length > 120 || /[\r\n\0]/.test(text)) return { error: 'The description must be a single line of at most 120 characters' };
      next.description = text || null;
    }
  }
  if (patch.sharedFolders !== undefined) {
    if (!Array.isArray(patch.sharedFolders)) return { error: 'sharedFolders must be an array' };
    if (patch.sharedFolders.length > 50) return { error: 'At most 50 shared folders are supported' };
    const base = db && activeRoot ? adminTreeRoot(db, activeRoot) : { ok: false };
    const normalized = [];
    const seen = new Set();
    for (const entry of patch.sharedFolders) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: 'Each shared folder needs a path and a readOnly flag' };
      if (!isSafeSharedFolderPath(entry.path)) return { error: `Invalid shared folder path: "${entry.path}"` };
      if (typeof entry.readOnly !== 'boolean') return { error: `Shared folder "${entry.path}" needs a readOnly boolean` };
      const key = entry.path.toLowerCase();
      if (seen.has(key)) return { error: `Shared folder "${entry.path}" is listed twice` };
      seen.add(key);
      if (base.ok) {
        const target = path.join(base.root, ...entry.path.split('/'));
        if (!insideRoot(base.root, target) || !isDirectoryNoSymlink(target)) {
          return { error: `Folder not found in the shared storage tree: "${entry.path}"` };
        }
      }
      normalized.push({ path: entry.path, readOnly: entry.readOnly });
    }
    next.sharedFolders = normalized;
  }
  return { value: next };
}

function validateUserPatch(db, patch) {
  if (!patch || typeof patch !== 'object') return { error: 'Invalid request' };
  const username = String(patch.username || '').trim();
  if (!SMB_USERNAME_RE.test(username)) return { error: 'Invalid username' };
  const password = String(patch.password || '');
  if (password.length < 8 || password.length > 200) return { error: 'SMB password must be between 8 and 200 characters' };
  let account;
  try {
    account = db.prepare('SELECT id FROM users WHERE username=?').get(username);
  } catch (error) {
    return { error: 'Could not look up the account' };
  }
  if (!account) return { error: 'No such account' };
  // The password is validated but intentionally NOT persisted. Samba account
  // provisioning (Phase 3 host step) reads it once from stdin at provision time.
  return { value: { username, createdAt: new Date().toISOString() } };
}

function queueSmbRevocation(db, username, reason = 'account removed') {
  const name = String(username || '').trim();
  if (!SMB_USERNAME_RE.test(name)) return false;
  const settingsModule = require('./server-settings');
  const current = settingsModule.get().smbPendingRevocations || [];
  const next = current.filter(entry => entry.username !== name);
  next.push({ username: name, reason: String(reason).slice(0, 200), at: new Date().toISOString() });
  const trimmed = next.slice(-500);
  settingsModule.save({ smbPendingRevocations: trimmed });
  return true;
}

module.exports = {
  settings,
  hostProbe,
  findSmbd,
  lanAddressHints,
  describeUsers,
  smbSharesForUsers,
  adminAccount,
  adminTreeRoot,
  resolveSharedFolderShares,
  buildConfText,
  folderTree,
  health,
  pendingProvisionCommands,
  status,
  validateConfigPatch,
  validateUserPatch,
  SMB_USERNAME_RE,
  SMB_MAX_INTERFACES,
  queueSmbRevocation
};
