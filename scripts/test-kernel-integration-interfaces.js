'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// Task D (m09350): isolated interface validation for host-gated integration
// surfaces. Nothing here touches a real host: kernel capability detection is
// exercised against fixture /proc/mounts + osrelease content, and SMB
// provisioning command generation is validated against fixture settings.
//
// This test MUST pass without root, without Samba, and without any host
// configuration change. Host integration itself remains gated.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// --- fixture helpers -------------------------------------------------------

function withFileContents(filePath, contents, fn) {
  const original = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (p === filePath) return contents;
    return original.call(this, p, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = original;
  }
}

// --- 1. project-quota capability detection ---------------------------------

async function testProjectQuota() {
  const { projectQuotaCapability } = require('../backend/core/platform-capabilities');
  const mountSample = [
    'tmpfs /dev tmpfs rw,nosuid,size=786432k,mode=755 0 0',
    '/dev/sda2 / ext4 rw,relatime,errors=remount-ro 0 0',
    '/dev/sdb1 /opt ext4 rw,relatime,prjquota 0 0',
  ].join('\n') + '\n';

  // No prjquota on the best-prefix mount for /srv/dumpbox/storage.
  const unsupported = withFileContents('/proc/mounts', mountSample, () =>
    projectQuotaCapability('/srv/dumpbox/storage'));
  assert.equal(unsupported.available, false, 'expected unavailable for /srv (no prjquota)');
  assert.equal(unsupported.mountpoint, '/', 'best-prefix mount is /');

  // prjquota on /opt: a storage root under /opt must detect support.
  const supported = withFileContents('/proc/mounts', mountSample, () =>
    projectQuotaCapability('/opt/dumpbox/storage'));
  assert.equal(supported.available, true, 'expected available under /opt (prjquota)');
  assert.equal(supported.filesystem, 'ext4', 'filesystem reported');
  assert.equal(supported.projectQuotaMounted, true, 'project quota flag detected');
  assert.equal(supported.supportedFilesystem, true, 'ext4 is supported');
}

// --- 2. fanotify capability detection --------------------------------------

async function testFanotify() {
  const { fanotifyCapability } = require('../backend/core/platform-capabilities');

  const modern = withFileContents('/proc/sys/kernel/osrelease', '7.0.0-42-generic\n', () =>
    fanotifyCapability());
  assert.equal(modern.available, true, 'modern kernel has fanotify');
  assert.equal(modern.reportFid, true, 'FAN_REPORT_FID since 5.1');
  assert.equal(modern.renameEvents, true, 'FAN_RENAME since 5.17');

  const ancient = withFileContents('/proc/sys/kernel/osrelease', '4.19.0\n', () =>
    fanotifyCapability());
  assert.equal(ancient.available, false, '4.19 lacks FAN_REPORT_FID');
  assert.equal(ancient.reportFid, false, 'reportFid false');
  assert.equal(ancient.renameEvents, false, 'renameEvents false');
  assert.ok(ancient.reason, 'reason present');
}

// --- 3. SMB provisioning CLI generation (fixture settings) ------------------

async function testSmbProvisionCommands() {
  const controller = require('../backend/core/smb-controller');
  const serverSettings = require('../backend/core/server-settings');

  // Isolated settings store that never touches the real server-settings.json.
  const saved = {
    smbEnabled: true,
    smbInterfaces: ['127.0.0.1'],
    smbShareName: 'dumpbox',
    smbUsers: [{ username: 'alice', createdAt: '2026-01-01T00:00:00Z' }],
  };

  // Provide a fixture passwd so the host-account check finds alice (the real
  // host passwd is never read and must not be a dependency of this test).
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-passwd-fixture-'));
  const fixturePasswd = path.join(fixtureDir, 'passwd');
  const me = os.userInfo();
  fs.writeFileSync(fixturePasswd, `root:x:0:0:root:/root:/bin/bash\nalice:x:${me.uid}:${me.gid}::/srv/users/alice:/bin/bash\n`);
  const savedPasswdEnv = process.env.DUMPBOX_TEST_PASSWD_PATH;
  process.env.DUMPBOX_TEST_PASSWD_PATH = fixturePasswd;

  // The run-user resolver validates that alice owns her storage subtree, so
  // create it (owned by the real process account) under the disposable fixture.
  const activeRoot = path.join(fixtureDir, 'storage');
  fs.mkdirSync(path.join(activeRoot, 'u1'), { recursive: true });

  // Stub server-settings.get so the controller treats the fixture as settings.
  const originalGet = serverSettings.get;
  serverSettings.get = () => ({ ...saved, smbPendingRevocations: [] });
  try {
    const db = { prepare: () => ({ all: () => [{ id: 1, username: 'alice', enabled: 1 }] }) };
    const commands = controller.pendingProvisionCommands(db, activeRoot);
    assert.ok(commands.length > 0, 'provisioning commands generated');
    const joined = commands.join('\n');
    assert.match(joined, /smbpasswd -a -s alice/, 'adds SMB user alice via stdin');
    assert.match(joined, /read -r -s SMB_PW/, 'password read from stdin, never argv');
    assert.doesNotMatch(joined, /alice:[^\s]+/, 'no password fragment in commands');
    assert.match(joined, /\[dumpbox-alice\]/, 'per-user share section generated');
    assert.match(joined, /valid users = alice/, 'share is restricted to alice');
    assert.doesNotMatch(joined, /valid users = .*,/, 'no multi-user share broadening');
    assert.match(joined, /testparm/, 'config validated on host');
    assert.match(joined, /systemctl reload smbd/, 'service reload generated');
    assert.match(joined, /pdbedit -L/, 'host verification step present');
  } finally {
    serverSettings.get = originalGet;
    if (savedPasswdEnv === undefined) delete process.env.DUMPBOX_TEST_PASSWD_PATH;
    else process.env.DUMPBOX_TEST_PASSWD_PATH = savedPasswdEnv;
    try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch {}
  }
}

// --- runner ----------------------------------------------------------------

async function main() {
  await testProjectQuota();
  await testFanotify();
  await testSmbProvisionCommands();
  console.log('Kernel-integration interface tests passed: project-quota detection, fanotify detection, SMB provisioning CLI shape.');
}

main().catch(error => { console.error(error); process.exit(1); });
