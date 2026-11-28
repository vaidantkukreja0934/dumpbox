'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Fresh-install / production-readiness tests for DumpBox SMB.
 *
 * Static checks run against source text. Functional checks use a sandbox PATH
 * with stub package managers and the helper's documented test seams; no real
 * package is installed, no live Samba file is written and no credential is
 * handled. The --from-db dry run uses a temporary DumpBox data directory.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const setup = read('scripts/setup-smb.sh');
const helper = read('backend/helper/dumpbox-smb-helper');
const installer = read('install.sh');
const redirect = read('scripts/apply-tailscale-smb-redirect.sh');
const release = read('scripts/build-release.sh');
const apply = read('scripts/prod-smb-apply.js');

let PASS = 0;
let FAIL = 0;
function check(name, fn) {
  try { fn(); PASS += 1; console.log('PASS ' + name); }
  catch (error) { FAIL += 1; console.error('FAIL ' + name + ': ' + error.message); }
}

function has(text, needle, label) { assert.ok(text.includes(needle), label || needle); }

check('root setup entry point exists, executable and mode-agnostic', () => {
  const file = path.join(ROOT, 'scripts/setup-smb.sh');
  assert.ok(fs.existsSync(file), 'setup-smb.sh missing');
  assert.ok(fs.statSync(file).mode & 0o111, 'setup-smb.sh must be executable');
  has(setup, 'if [ "$(id -u)" -ne 0 ]', 'root gate');
  has(setup, 'REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)', 'script-relative repo');
  for (const mode of ['install|disable|verify', 'install)', 'disable)', 'verify)']) has(setup, mode, mode);
});

check('setup wires helper, packages, config, optional Tailscale and verification', () => {
  has(setup, '"$HELPER_INSTALLER" install', 'helper install');
  has(setup, '"$HELPER" install-packages', 'package install');
  has(setup, '"$NODE_BIN" "$APPLY" --from-db --apply', 'clean-install config apply');
  has(setup, 'bash "$REDIRECT" add', 'Tailscale add');
  has(setup, '"$HELPER" restore-config', 'rollback restore');
  has(setup, 'testparm -s "$MAIN"', 'config validation');
  has(setup, 'systemctl enable --now dumpbox-smb-redirect.service', 'boot persistence');
});

check('setup contains no personal network values', () => {
  assert.ok(!/\/home\/[A-Za-z0-9_.-]+/.test(setup), 'personal home path in setup');
  assert.ok(!/\b100\.(84|94)\.\d+\.\d+\b/.test(setup), 'personal IP in setup');
  assert.ok(!/[A-Za-z0-9-]+\.ts\.net/.test(setup), 'Tailscale hostname in setup');
});

check('install.sh offers opt-in SMB with generic fallback', () => {
  has(installer, 'DUMPBOX_INSTALL_SMB', 'opt-in flag');
  has(installer, 'scripts/setup-smb.sh', 'setup script reference');
  has(installer, 'pkexec env', 'desktop elevation');
  has(installer, 'sudo -n env', 'non-interactive elevation');
  has(installer, 'no non-interactive elevation available', 'honest fallback');
  assert.ok(!/NOPASSWD/.test(installer), 'no NOPASSWD in installer');
});

check('helper package install is multi-distro and idempotent', () => {
  for (const pm of ['apt', 'dnf', 'zypper', 'pacman', 'apk']) has(helper, `${pm})`, `${pm} case`);
  has(helper, 'DMPBOX_PACKAGES_PRESENT', 'idempotent skip');
  has(helper, 'DUMPBOX_TEST_OS_RELEASE_PATH', 'os-release seam');
  has(helper, 'DUMPBOX_TEST_PACKAGE_MANAGER', 'package manager seam');
  has(helper, 'samba samba-common-bin', 'apt package allowlist');
  assert.ok(!/NOPASSWD/.test(helper), 'no NOPASSWD in helper');
});

check('Tailscale redirect waits, stays idempotent and is reversible', () => {
  has(redirect, 'DUMPBOX_TAILSCALE_WAIT_SECONDS', 'boot wait seam');
  has(redirect, 'iptables -C', 'idempotent rule check');
  has(redirect, 'iptables -D', 'removal');
  has(redirect, 'remove) MODES=(remove)', 'remove mode');
});

check('release package carries scripts and docs', () => {
  has(release, 'scripts', 'scripts in RELEASE_ITEMS');
  has(release, 'docs', 'docs in RELEASE_ITEMS');
  for (const doc of ['docs/SMB-INSTALLATION.md', 'docs/PLATFORM-MATRIX.md', 'docs/INSTALLATION.md']) {
    assert.ok(fs.existsSync(path.join(ROOT, doc)), `${doc} missing`);
  }
  has(read('docs/SMB-INSTALLATION.md'), 'setup-smb.sh', 'install doc covers setup');
  has(read('docs/PLATFORM-MATRIX.md'), 'UmbrelOS', 'platform limitation documented');
});

check('clean-install DB derivation is read-only and credential-free', () => {
  has(apply, '--from-db');
  has(apply, 'SELECT id, username FROM users ORDER BY id');
  has(apply, 'readonly: true');
  assert.ok(!/password\s*=\s*['"]/.test(apply), 'no password default');
});

check('setup refuses non-root invocation', () => {
  if (process.getuid && process.getuid() === 0) return; // privileged runners skip
  const result = spawnSync('bash', [path.join(ROOT, 'scripts/setup-smb.sh'), 'install'], { encoding: 'utf8' });
  assert.equal(result.status, 1, 'non-root install must abort');
  has(result.stderr, 'run as root', 'root gate message');
});

check('--from-db dry run derives accounts from a temporary DumpBox database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-from-db-'));
  try {
    // Synthetic settings: a clean public source tree has no live data/ dir.
    fs.writeFileSync(path.join(dir, 'server-settings.json'), JSON.stringify({ smbUsers: [], smbEnabled: true }), { mode: 0o600 });
    // Provide a fake /etc/passwd so account resolution is deterministic and
    // does not depend on which Unix accounts happen to exist on the runner.
    // Use the runner's own uid/gid (non-zero) so the disposable storage subtree
    // created below matches the ownership check without needing root.
    const uid = process.getuid ? process.getuid() : 1000;
    const gid = process.getgid ? process.getgid() : 1000;
    const passwdPath = path.join(dir, 'passwd');
    fs.writeFileSync(passwdPath, `testuser:x:${uid}:${gid}:test user:/nonexistent/testuser:/bin/sh\n`);
    // The dry run resolves run-user ownership against the storage subtree;
    // give it a disposable active root owned by that account's uid/gid.
    const storageDir = path.join(dir, 'storage');
    const activeRoot = path.join(storageDir, 'active', 'u1');
    fs.mkdirSync(activeRoot, { recursive: true });
    const dbPath = path.join(dir, 'dumpbox.db');
    const Database = require(path.join(ROOT, 'node_modules/better-sqlite3'));
    const db = new Database(dbPath);
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL)');
    db.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(1, 'testuser');
    db.close();
    const includesDir = path.join(dir, 'smb.conf.d');
    const mainConfPath = path.join(dir, 'smb.conf');
    const fragment = path.join(includesDir, 'dumpbox.conf');
    const testBin = path.join(dir, 'bin');
    fs.mkdirSync(includesDir, { recursive: true });
    fs.mkdirSync(testBin);
    fs.writeFileSync(mainConfPath, '[global]\n   workgroup = WORKGROUP\n', 'utf8');
    fs.writeFileSync(fragment, '[dumpbox]\n   path = /tmp/dumpbox-before-test\n', { mode: 0o600 });
    fs.writeFileSync(path.join(testBin, 'testparm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const before = fs.statSync(fragment).mtimeMs;
    const env = {
      ...process.env,
      PATH: `${testBin}:${process.env.PATH || ''}`,
      DUMPBOX_DATA_DIR: dir,
      DUMPBOX_STORAGE_DIR: storageDir,
      DUMPBOX_TEST_DB_PATH: dbPath,
      DUMPBOX_TEST_PASSWD_PATH: passwdPath,
      DUMPBOX_TEST_SMB_MAIN_CONF: mainConfPath,
      DUMPBOX_TEST_SMB_INCLUDES_DIR: includesDir,
      DUMPBOX_TEST_SMB_CONF_PATH: fragment,
    };
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts/prod-smb-apply.js'), '--from-db'], { encoding: 'utf8', env });
    assert.equal(result.status, 0, `dry run failed: ${result.stderr}\n${result.stdout}`);
    has(result.stdout, 'FROM_DB_USERS=1');
    assert.ok(/users\s*:\s*testuser/.test(result.stdout), 'derived user appears in dry-run summary');
    assert.equal(fs.statSync(fragment).mtimeMs, before, 'dry run must not touch the live fragment');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- functional: package-manager detection with stubs ----------------------
function packageSandbox(kind, withSmbd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-install-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'packages.log');
  const managers = ['apt-get', 'dnf', 'zypper', 'pacman', 'apk'];
  for (const name of managers) {
    // A successful install leaves a fake smbd behind, simulating the real
    // package manager installing Samba binaries.
    fs.writeFileSync(path.join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> "$DUMPBOX_TEST_PKG_LOG"\ncase " $* " in *install*|*add*) printf '#!/bin/sh\\nexit 0\\n' > "${bin}/smbd"; chmod 755 "${bin}/smbd";; esac\nexit 0\n`,
      { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'testparm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (withSmbd) fs.writeFileSync(path.join(bin, 'smbd'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const osRelease = path.join(dir, 'os-release');
  fs.writeFileSync(osRelease, kind === 'fedora' ? 'ID=fedora\n' : kind === 'unknown' ? 'ID=plan9\n' : 'ID=ubuntu\nID_LIKE=debian\n');
  const env = {
    ...process.env,
    PATH: `${bin}:/usr/bin:/bin`,
    DUMPBOX_TEST_OS_RELEASE_PATH: osRelease,
    DUMPBOX_TEST_PKG_LOG: log,
    DUMPBOX_TEST_HELPER_ALLOW_NONROOT: '1',
  };
  delete env.DUMPBOX_TEST_PACKAGE_MANAGER;
  const result = spawnSync(path.join(ROOT, 'backend/helper/dumpbox-smb-helper'), ['install-packages'], { encoding: 'utf8', env });
  return { result, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', dir };
}

check('fresh apt host installs only allowlisted Samba packages', () => {
  const r = packageSandbox('ubuntu', false);
  try {
    assert.equal(r.result.status, 0, r.result.stderr);
    has(r.result.stdout, 'DMPBOX_OK_INSTALL_PACKAGES');
    has(r.result.stdout, 'DMPBOX_STEP install-deps');
    has(r.log, 'apt-get update');
    has(r.log, 'apt-get install -y --no-install-recommends samba samba-common-bin');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

check('dnf host uses the rpm Samba package set', () => {
  const r = packageSandbox('fedora', false);
  try {
    assert.equal(r.result.status, 0, r.result.stderr);
    has(r.log, 'dnf install -y samba samba-client');
    assert.ok(!r.log.includes('apt-get'), 'apt must not be used on dnf host');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

check('existing Samba tools skip package installation', () => {
  const r = packageSandbox('ubuntu', true);
  try {
    assert.equal(r.result.status, 0, r.result.stderr);
    has(r.result.stdout, 'DMPBOX_PACKAGES_PRESENT');
    assert.equal(r.log, '', 'no package manager call when Samba exists');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

check('unsupported distribution fails closed without installing anything', () => {
  const r = packageSandbox('unknown', false);
  try {
    assert.equal(r.result.status, 1, 'unsupported distro must abort');
    has(r.result.stderr, 'unsupported Linux distribution');
    assert.equal(r.log, '', 'no package manager call on unsupported distro');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

console.log(`SMB fresh-install tests passed: ${PASS} passed, ${FAIL} failed.`);
if (FAIL) process.exitCode = 1;
