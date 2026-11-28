#!/usr/bin/env node
'use strict';

/*
 * Production SMB fragment (re)generator/installer.
 *
 * Uses the same product code paths as the Admin Console one-click enable:
 *   - smb-config.buildPerUserSmbConf (generator, incl. recycle VFS when
 *     the module is present and `hide dot files`),
 *   - dynamic trusted binding (loopback + LAN + Tailscale CGNAT) when no
 *     explicit interfaces are configured,
 *   - real `testparm` validation of the merged configuration BEFORE any
 *     privileged write.
 *
 * Invocation (elevated, e.g. `pkexec node scripts/prod-smb-apply.js --apply`):
 *   without --apply: dry-run, prints what would change and validates.
 *   with    --apply: installs the fragment, backs the previous fragment up
 *                    (timestamped), restarts only smbd, verifies.
 *   --from-db: when no SMB users are configured, use the DumpBox accounts
 *              from the application database (clean-install automation).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Verify the runtime BEFORE loading product modules: several of them require
// native addons (better-sqlite3) compiled for a specific Node ABI. Loading on
// an unverified runtime can hard-crash the apply script mid-deployment.
const NODE_PARTS = (process.versions && process.versions.node || '').split('.').map(Number);
const NODE_MAJOR = NODE_PARTS[0];
const NODE_MINOR = NODE_PARTS[1] || 0;
const NODE_SUPPORTED = (NODE_MAJOR === 22 && NODE_MINOR >= 12) || (NODE_MAJOR === 20 && NODE_MINOR >= 19);
if (!NODE_SUPPORTED) {
  console.error(`ABORT: Node 20.19+ or 22.12+ is required (found ${process.versions.node || 'unknown'}). Refusing to load native modules on an unverified runtime.`);
  process.exit(1);
}

const ROOT = path.resolve(__dirname, '..');
const serverSettings = require(path.join(ROOT, 'backend/core/server-settings'));
const { ACTIVE } = require(path.join(ROOT, 'backend/core/storage'));
const smbConfig = require(path.join(ROOT, 'backend/core/smb-config'));
const smbEnable = require(path.join(ROOT, 'backend/core/smb-enable'));
const smbController = require(path.join(ROOT, 'backend/core/smb-controller'));
const { placeGlobalInclude } = require(path.join(ROOT, 'backend/core/smb-include'));
const { resolveSambaRunAccount } = require(path.join(ROOT, 'backend/core/smb-account'));

const MAIN_CONF = process.env.DUMPBOX_TEST_SMB_MAIN_CONF || '/etc/samba/smb.conf';
const INCLUDES_DIR = process.env.DUMPBOX_TEST_SMB_INCLUDES_DIR || '/etc/samba/smb.conf.d';
const FRAGMENT_PATH = process.env.DUMPBOX_TEST_SMB_CONF_PATH || path.join(INCLUDES_DIR, 'dumpbox.conf');
const INCLUDE_PREFIX = 'include = ';

function cliRunUserOverride() {
  const flagIndex = process.argv.indexOf('--run-user');
  if (flagIndex !== -1 && process.argv[flagIndex + 1]) return String(process.argv[flagIndex + 1]).trim();
  return String(process.env.DUMPBOX_SMB_RUN_USER || '').trim();
}

function main() {
  console.log(`NODE_VERIFIED=${process.versions.node}`);
  const apply = process.argv.includes('--apply');
  const settings = smbController.settings();
  const det = smbEnable.detect();

  // Effective binding is always the union of the dynamic trusted default
  // (loopback + LAN + Tailscale) and any explicitly configured trusted
  // entries. This guarantees a restart of smbd can never silently restrict
  // the share to a stale narrow list while still honoring blanket overrides.
  const dynamic = smbConfig.defaultTrustedBinding(det.networks.hostInterfaces);
  let binding = dynamic;
  if (Array.isArray(settings.interfaces) && settings.interfaces.length) {
    const explicit = smbConfig.resolveTrustedBinding(settings.interfaces, det.networks.hostInterfaces);
    if (!explicit.ok) {
      console.error(`ABORT: trusted binding could not be established: ${explicit.error}`);
      process.exit(1);
    }
    binding = {
      ok: true,
      binding: [...new Set([...dynamic.binding, ...explicit.binding])],
      warnings: [...new Set([...dynamic.warnings, ...explicit.warnings])],
    };
  }
  if (binding.warnings.length) console.error(`WARNING: ${binding.warnings.join(' ')}`);

  const users = settings.users.map(u => ({ username: u.username, userId: u.userId }));
  // Clean-install path: before the administrator has configured SMB users in
  // the UI, serve every existing DumpBox account. This never invents accounts
  // or credentials — passwords are still provisioned through the SMB UI.
  if (!users.length && process.argv.includes('--from-db')) {
    const dbPath = process.env.DUMPBOX_TEST_DB_PATH || path.join(serverSettings.DATA, 'dumpbox.db');
    if (!fs.existsSync(dbPath)) {
      console.error(`ABORT: DumpBox database not found at ${dbPath}; start the app once and create an account before enabling SMB.`);
      process.exit(1);
    }
    const Database = require('better-sqlite3');
    const db = new Database(dbPath, { readonly: true });
    let rows;
    try {
      rows = db.prepare('SELECT id, username FROM users ORDER BY id').all();
    } catch (error) {
      db.close();
      console.error(`ABORT: could not read DumpBox accounts: ${error.message}`);
      process.exit(1);
    }
    db.close();
    for (const row of rows) users.push({ username: row.username, userId: row.id });
    console.log(`FROM_DB_USERS=${users.length}`);
  }
  if (!users.length) {
    console.error('ABORT: no SMB users configured — nothing to serve.');
    process.exit(1);
  }

  // Resolve missing account ids from the product database (source of truth).
  const missingIds = users.filter(u => !u.userId);
  if (missingIds.length) {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(serverSettings.DATA, 'dumpbox.db'), { readonly: true });
    for (const u of missingIds) {
      const row = db.prepare('SELECT id FROM users WHERE username=?').get(u.username);
      if (!row) {
        console.error(`ABORT: no DumpBox account for SMB user "${u.username}".`);
        process.exit(1);
      }
      u.userId = row.id;
    }
    db.close();
  }

  // Resolve each configured DumpBox SMB user to its canonical Unix account
  // (case-insensitive) — Samba's passdb/valid users refer to Unix usernames.
  const { accountCheck } = require(path.join(ROOT, 'backend/core/smb-enable'));
  const byAcct = new Map(accountCheck(users.map(u => u.username)).map(a => [a.username, a]));
  const invalidUsers = users.filter(u => {
    const a = byAcct.get(u.username);
    return !a || !a.exists || a.uid === 0;
  });
  if (invalidUsers.length) {
    console.error(`ABORT: no valid non-root Unix account for SMB user(s): ${invalidUsers.map(u => u.username).join(', ')}`);
    process.exit(1);
  }
  const canonicalUsers = users.map(u => ({ ...u, username: byAcct.get(u.username).unixUsername || u.username }));

  // The forced Unix account is derived from the configured DumpBox SMB
  // account + its storage subtree ownership — never from the process euid
  // (pkexec runs this as root, which would force shares to root).
  const runAccount = resolveSambaRunAccount({
    configuredUsername: users[0] ? users[0].username : '',
    userId: users[0] ? users[0].userId : null,
    activeRoot: ACTIVE,
    passwdPath: process.env.DUMPBOX_TEST_PASSWD_PATH || '/etc/passwd',
    override: cliRunUserOverride(),
  });
  if (!runAccount.ok) {
    console.error(`ABORT: ${runAccount.error}`);
    process.exit(1);
  }
  const generated = smbConfig.buildPerUserSmbConf({
    sharePath: ACTIVE,
    shareNameBase: settings.shareName,
    interfaces: binding.binding,
    runUser: runAccount.username,
    servers: canonicalUsers,
  });
  if (generated.error) {
    console.error(`ABORT: generator error: ${generated.error}`);
    process.exit(1);
  }
  const fragmentText = generated.text;

  // Validate merged config in a temp sandbox before touching anything live.
  if (!fs.existsSync(MAIN_CONF)) {
    console.error(`ABORT: main Samba configuration missing (${MAIN_CONF})`);
    process.exit(1);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-'));
  const mainCopy = path.join(tmp, 'smb.conf');
  const fragCopy = path.join(tmp, 'dumpbox.conf');
  // The live main config already includes the (root-only) production fragment;
  // validate against a copy that points at our readable temp fragment instead.
  const mainText = fs.readFileSync(MAIN_CONF, 'utf8');
  // Strip the live root-only fragment include first, then point the sandbox
  // copy at our readable temp fragment. Without the strip pass, both includes
  // survive and testparm fails on unprivileged dry runs.
  const cleanMain = placeGlobalInclude(mainText, FRAGMENT_PATH, true);
  fs.writeFileSync(mainCopy, placeGlobalInclude(cleanMain, fragCopy));
  fs.writeFileSync(fragCopy, fragmentText, { mode: 0o600 });
  const tp = spawnSync('testparm', ['-s', mainCopy], { encoding: 'utf8' });
  if (tp.status !== 0) {
    console.error(`ABORT: testparm rejected the merged configuration:\n${tp.stdout}\n${tp.stderr}`);
    process.exit(1);
  }

  const normalizedMainText = placeGlobalInclude(mainText, FRAGMENT_PATH);
  const includePresent = normalizedMainText === mainText;
  console.log(`DRY-RUN SUMMARY (apply=${apply})`);
  console.log(`  interfaces       : ${binding.binding.join(' ')}`);
  console.log(`  share name base  : ${settings.shareName}`);
  console.log(`  users            : ${users.map(u => u.username).join(', ')} (unix: ${canonicalUsers.map(u => u.username).join(', ')})`);
  console.log(`  force user/group : ${runAccount.username} (uid ${runAccount.uid}, gid ${runAccount.gid}, resolved via ${runAccount.used})`);
  console.log(`  storage owner     : ${runAccount.storageOwner.uid}:${runAccount.storageOwner.gid} (u${users[0] ? users[0].userId : '?'})`);
  console.log(`  fragment (${fragmentText.length} B) -> ${FRAGMENT_PATH}`);
  console.log(`  main include line present: ${includePresent}`);
  console.log(`  testparm merged validation: OK`);
  console.log('\n--- generated fragment (preview) ---\n');
  console.log(fragmentText);

  if (!apply) {
    console.log('Not applying (dry-run). Re-run with --apply to install and restart smbd.');
    return;
  }
  if (process.getuid() !== 0) {
    console.error('ABORT: --apply must run as root (e.g. `pkexec node scripts/prod-smb-apply.js --apply`).');
    process.exit(1);
  }

  // Install fragment (previous fragment preserved timestamped).
  if (fs.existsSync(FRAGMENT_PATH)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(FRAGMENT_PATH, `${FRAGMENT_PATH}.bak-${stamp}`);
  }
  fs.writeFileSync(FRAGMENT_PATH, fragmentText, { mode: 0o600 });
  if (!includePresent) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(MAIN_CONF, `${MAIN_CONF}.bak-${stamp}`);
    const stat = fs.statSync(MAIN_CONF);
    const tempMain = `${MAIN_CONF}.dumpbox-tmp-${process.pid}`;
    fs.writeFileSync(tempMain, normalizedMainText, { mode: stat.mode & 0o777 });
    fs.chownSync(tempMain, stat.uid, stat.gid);
    fs.renameSync(tempMain, MAIN_CONF);
  }

  const restart = spawnSync('systemctl', ['restart', 'smbd'], { encoding: 'utf8' });
  if (restart.status !== 0) {
    console.error(`FAIL: systemctl restart smbd exited ${restart.status}:\n${restart.stdout}\n${restart.stderr}`);
    process.exit(1);
  }
  const active = spawnSync('systemctl', ['is-active', 'smbd'], { encoding: 'utf8' });
  console.log(`smbd is-active: ${active.stdout.trim()} (${active.status})`);
  if (active.status !== 0 || active.stdout.trim() !== 'active') {
    console.error('FAIL: smbd is not active after restart — deployment succeeded on disk but the service is down.');
    process.exit(1);
  }
  console.log('VERIFY: `ss -ltnp | grep -E ":139|:445"` and smbclient listing.');
}

main();
