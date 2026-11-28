'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Focused tests for the source-side SMB provisioning workflow
 * (backend/core/smb-provision.js). All tests use a fake command runner and
 * disposable files; nothing touches the host.
 *
 * The provisioner reads application settings through the real
 * server-settings module, so this fixture points DUMPBOX_DATA_DIR at a
 * disposable directory with a controlled server-settings.json. The fake
 * /etc/passwd (DUMPBOX_TEST_PASSWD_PATH) provides the Unix account `alice`
 * owned by the current uid, matching the storage subtree the test creates.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-prov-env-'));
const dataDir = path.join(TEST_ROOT, 'data');
const storageDir = path.join(TEST_ROOT, 'storage');
const activeRoot = path.join(storageDir, 'active');
const passwdPath = path.join(TEST_ROOT, 'passwd');
const HELPER_LOG = path.join(TEST_ROOT, 'helper.log');

const myUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
const myGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
fs.mkdirSync(path.join(activeRoot, 'u1'), { recursive: true });
fs.writeFileSync(passwdPath, `alice:*:${myUid}:${myGid}::/srv/users/alice:/bin/bash\n`, 'utf8');

process.env.DUMPBOX_DATA_DIR = dataDir;
process.env.DUMPBOX_STORAGE_DIR = storageDir;
process.env.DUMPBOX_TEST_PASSWD_PATH = passwdPath;
process.env.DUMPBOX_TEST_HELPER_PATH = path.join(ROOT, 'backend/helper/dumpbox-smb-helper');
process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '1';
process.env.DUMPBOX_TEST_HELPER_SPAWN = path.join(ROOT, 'scripts/fixtures/smb-helper-spawn-stub.js');
process.env.DUMPBOX_TEST_HELPER_LOG = HELPER_LOG;
process.env.DUMPBOX_TEST_HELPER_METHODS = 'direct';

function clearHelperLog() {
  try { fs.unlinkSync(HELPER_LOG); } catch {}
}
function readHelperLog() {
  try { return fs.readFileSync(HELPER_LOG, 'utf8'); } catch { return ''; }
}
function logLines() {
  return readHelperLog().split('\n').filter(Boolean);
}
clearHelperLog();

function writeSettings(extra) {
  fs.mkdirSync(dataDir, { recursive: true });
  const settings = Object.assign(
    {},
    {
      smbUsers: [{ username: 'alice', createdAt: '2026-01-01T00:00:00Z' }],
      smbPendingRevocations: [],
      smbInterfaces: ['127.0.0.1'],
      smbShareName: 'dumpbox',
    },
    extra,
  );
  fs.writeFileSync(path.join(dataDir, 'server-settings.json'), JSON.stringify(settings), 'utf8');
}
writeSettings();

const { SmbProvisioner } = require('../backend/core/smb-provision');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

function makeRunner(overrides) {
  const calls = [];
  const hostAccounts = new Set(overrides.hostAccounts || []);
  const failSuffixes = (overrides.failSuffixes || []).map(s => String(s));
  const runner = (cmd, args, opts) => {
    calls.push({ cmd, args: args || [], hasInput: !!(opts && opts.input), input: (opts && opts.input) || '' });
    const key = cmd + ' ' + (args || []).join(' ');
    if (failSuffixes.some(s => key.endsWith(s))) {
      return { code: 1, stdout: '', stderr: `forced failure: ${key}` };
    }
    if (/command -v /.test(key)) {
      const bin = args[args.length - 1];
      return { code: 0, stdout: `/usr/sbin/${bin}\n`, stderr: '' };
    }
    if (/pdbedit -L/.test(key)) {
      return { code: 0, stdout: [...hostAccounts].map(u => `${u}:1000:...`).join('\n') + '\n', stderr: '' };
    }
    if (/smbpasswd -a/.test(key)) {
      hostAccounts.add(args[args.length - 1]);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (/smbpasswd -x/.test(key)) {
      hostAccounts.delete(args[args.length - 1]);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (/testparm/.test(key)) {
      return { code: 0, stdout: 'Loaded services file OK.\n', stderr: '' };
    }
    if (/systemctl reload/.test(key)) {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (/smbcontrol/.test(key)) {
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected command: ${key}` };
  };
  runner.calls = calls;
  runner.hostAccounts = hostAccounts;
  return runner;
}

function makeProvisioner(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-provision-'));
  clearHelperLog();
  const runner = makeRunner(opts);
  const confPath = path.join(dir, 'smb.conf');
  const stagingConf = path.join(dir, 'smb.staging.conf');
  const db = { prepare: () => ({ all: () => [{ id: 1, username: 'alice', enabled: 1 }] }) };
  const provisioner = new SmbProvisioner({
    db,
    activeRoot,
    allowHostOps: true,
    runner,
    confPath,
    stagingConf,
  });
  return { provisioner, runner, dir, db };
}

// --- 1. dependency missing -> unsupported, no writes -------------------------
check('reports unsupported when tools missing', () => {
  const runner = () => ({ code: 1, stdout: '', stderr: 'not found' });
  const p = new SmbProvisioner({ db: { prepare: () => ({ all: () => [] }) }, activeRoot: '/x', allowHostOps: true, runner, confPath: '/nonexistent/dumpbox.conf', stagingConf: '/nonexistent/staging.conf' });
  const cap = p.capabilities();
  assert.strictEqual(cap.supported, false);
  assert.strictEqual(cap.missing.length, 3);
});

// --- 2. happy path: deps, testparm before install, reload, account add ------
check('provisions config and account on happy path', () => {
  const { provisioner, runner } = makeProvisioner({});
  const res = provisioner.provision({ alice: 'supersecretpw1' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.state, 'provisioned');
  assert.deepStrictEqual(res.created, ['alice']);
  const keys = runner.calls.map(c => c.cmd + ' ' + c.args.join(' '));
  assert.ok(keys.some(k => k.startsWith('testparm')), 'staging testparm validation ran');
  const lines = logLines();
  const installIdx = lines.findIndex(l => l.startsWith('OP install-config'));
  const reloadIdx = lines.findIndex(l => l.startsWith('OP reload'));
  const addIdx = lines.findIndex(l => l.startsWith('OP provision-account'));
  assert.ok(installIdx >= 0, 'helper install-config invoked');
  assert.ok(installIdx < reloadIdx, 'install before reload');
  assert.ok(addIdx > installIdx, 'account created after config install');
  const addLine = lines[addIdx];
  assert.ok(addLine.includes('ARGS ["alice"]'), 'username passed as sole argument');
  assert.ok(!addLine.includes('supersecretpw1'), 'password not in argv');
  assert.ok(/INPUT_LEN [1-9][0-9]*/.test(addLine), 'password delivered via stdin');
});

// --- 3. password secrecy: never in argv, delivered via stdin -----------------
check('never places passwords in command arguments', () => {
  const { provisioner } = makeProvisioner({});
  provisioner.provision({ alice: 'supersecretpw1' });
  const log = readHelperLog();
  assert.ok(!log.includes('supersecretpw1'), 'password leaked into helper argv/env');
  const add = logLines().find(l => l.startsWith('OP provision-account'));
  assert.ok(add, 'provision-account call exists');
  assert.ok(/INPUT_LEN [1-9][0-9]*/.test(add), 'password delivered via stdin');
});

// --- 4. testparm failure -> nothing installed, no reload, staged removed -----
check('rolls back fully when testparm fails', () => {
  const { provisioner, runner, dir } = makeProvisioner({ failSuffixes: ['smb.staging.conf'] });
  const res = provisioner.provision({ alice: 'supersecretpw1' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.state, 'failed');
  assert.ok(!logLines().some(l => l.startsWith('OP install-config')), 'helper install-config must not run');
  assert.strictEqual(fs.existsSync(path.join(dir, 'smb.staging.conf')), false, 'staging file removed');
  assert.ok(!runner.calls.some(c => c.cmd === 'systemctl' && c.args[0] === 'reload'), 'no reload after failed validation');
});

// --- 5. account-add failure mid-run -> rollback everything -------------------
check('rolls back config and created accounts when an add fails', () => {
  process.env.DUMPBOX_TEST_HELPER_FAIL_ACCOUNT = '1';
  const { provisioner, runner, dir } = makeProvisioner({ hostAccounts: [] });
  const res = provisioner.provision({ alice: 'supersecretpw1' });
  delete process.env.DUMPBOX_TEST_HELPER_FAIL_ACCOUNT;
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.state, 'failed');
  const lines = logLines();
  assert.ok(lines.some(l => l.startsWith('OP restore-config')), 'config restored on failure');
  assert.ok(!lines.some(l => l.startsWith('OP remove-account')), 'no accounts needed removal (none created)');
  assert.strictEqual(fs.existsSync(path.join(dir, 'smb.conf')), false, 'no host config left behind');
});

// --- 6. idempotency: existing account skipped, no duplicate add --------------
check('setup is idempotent for existing accounts', () => {
  process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS = 'alice';
  const { provisioner } = makeProvisioner({ hostAccounts: ['alice'] });
  const res = provisioner.provision({ alice: 'supersecretpw1' });
  delete process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS;
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.created, [], 'no new accounts');
  assert.ok(!logLines().some(l => l.startsWith('OP provision-account')), 'no duplicate add');
});

// --- 7. removal is idempotent -----------------------------------------------
check('removeAccount is idempotent and removes the host account', () => {
  process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS = 'alice';
  const { provisioner } = makeProvisioner({ hostAccounts: ['alice'] });
  const r1 = provisioner.removeAccount('alice');
  delete process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS;
  assert.strictEqual(r1.ok, true);
  assert.ok(logLines().some(l => l.startsWith('OP remove-account')), 'remove-account invoked');
  const r2 = provisioner.removeAccount('alice');
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.detail, 'Account not present; nothing to do.');
});

// --- 8. invalid username rejected before any runner call ---------------------
check('invalid username is rejected without invoking the host', () => {
  // Hostile usernames are rejected by server-settings validation on read, so
  // describe() must fail closed (throw) instead of attempting host mutations.
  writeSettings({ smbUsers: [{ username: 'alice;rm -rf /', createdAt: '2026-01-01T00:00:00Z' }] });
  const { provisioner, runner } = makeProvisioner({});
  const callsBefore = runner.calls.length;
  let threw = false;
  try {
    provisioner.describe();
  } catch {
    threw = true;
  }
  assert.ok(threw, 'describe fails closed on invalid settings');
  const newCalls = runner.calls.slice(callsBefore);
  assert.ok(!newCalls.some(c => c.cmd === 'smbpasswd'), 'no account mutation during describe');
  writeSettings();
});

// --- 9. permission denied runner -> failed state, no claim -------------------
check('reports failure when runner permission is denied', () => {
  const { provisioner } = makeProvisioner({ failCommands: ['testparm -s /x/smb.staging.conf'] });
  const p2 = new SmbProvisioner({
    db: { prepare: () => ({ all: () => [] }) },
    activeRoot: '/x',
    allowHostOps: true,
    runner: () => ({ code: 1, stdout: '', stderr: 'EACCES' }),
    confPath: '/x/smb.conf',
    stagingConf: '/x/smb.staging.conf',
  });
  const res = p2.provision({ alice: 'supersecretpw1' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.state, 'unsupported');
});

// --- 10. staged instructions contain no secrets ------------------------------
check('pending instructions carry no secrets', () => {
  const { provisioner } = makeProvisioner({});
  const instructions = provisioner.pendingInstructions().join('\n');
  assert.ok(!instructions.includes('supersecretpw1'));
  assert.ok(instructions.includes('smbpasswd -a -s alice'));
  assert.ok(instructions.includes('testparm'));
});

console.log(`SMB provisioning tests passed: ${passed}/${passed}`);
if (process.exitCode) process.exit(process.exitCode);
