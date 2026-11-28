#!/usr/bin/env node
// Unit coverage for smb-enable.serviceControl under the privileged-helper
// architecture: fixed ops only, elevation selection, fail-closed gating,
// state verification, and environment sanitization. The helper boundary is
// exercised through the real invoke() path with a spawn override stub.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-svc-'));
process.env.DUMPBOX_DATA_DIR = tmp;
process.env.DUMPBOX_TEST_HELPER_PATH = path.join(ROOT, 'backend/helper/dumpbox-smb-helper');
process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '1';
process.env.DUMPBOX_TEST_HELPER_SPAWN = path.join(ROOT, 'scripts/fixtures/smb-helper-spawn-stub.js');
process.env.DUMPBOX_TEST_HELPER_LOG = path.join(tmp, 'helper.log');
process.env.DUMPBOX_TEST_HELPER_METHODS = 'pkexec';
process.env.DUMPBOX_TEST_SMB_RUNNER = path.join(ROOT, 'scripts/fixtures/smb-enable-runner-stub.js');
process.env.DUMPBOX_TEST_SMB_DAEMONS = '/usr/sbin/smbd';
process.env.DUMPBOX_TEST_SYSTEMCTL_PRESENT = '1';
process.env.DUMPBOX_TEST_HOST_INTERFACES = '';
process.env.DUMPBOX_TEST_PASSWD_PATH = '/etc/passwd';

const { serviceControl, sanitizedEnv } = require('../backend/core/smb-enable');
const det = { elevation: { methods: ['pkexec'] }, service: { systemdAvailable: true } };

const readLog = () => (fs.existsSync(process.env.DUMPBOX_TEST_HELPER_LOG)
  ? fs.readFileSync(process.env.DUMPBOX_TEST_HELPER_LOG, 'utf8').split('\n').filter(Boolean)
  : []);
function clearLog() { try { fs.unlinkSync(process.env.DUMPBOX_TEST_HELPER_LOG); } catch {} }

// Invalid action is rejected before anything runs.
clearLog();
const invalid = serviceControl({ action: 'stop', sudoMethod: 'pkexec', det });
assert.equal(invalid.ok, false);
assert.match(invalid.error, /reload, start, restart/);
assert.equal(readLog().length, 0, 'no helper call may run for an invalid action');

// Stop is also rejected by the backend route earlier; serviceControl itself
// must never expose daemon-wide stop.

// reload is a fixed, targeted operation and succeeds without state games.
clearLog();
const reloadOk = serviceControl({ action: 'reload', sudoMethod: 'pkexec', det });
assert.equal(reloadOk.ok, true);
assert.equal(reloadOk.state, 'reloaded');
assert.ok(readLog().some(l => l.startsWith('OP reload')), 'helper reload invoked');

// start/restart run as fixed operations and verify the real service state.
clearLog();
const startOk = serviceControl({ action: 'start', sudoMethod: 'pkexec', det });
assert.equal(startOk.ok, true);
assert.equal(startOk.state, 'active');
assert.ok(readLog().some(l => l.startsWith('OP start')), 'helper start invoked');
assert.ok(readLog().some(l => l.startsWith('OP start') && l.includes('INPUT_LEN 0')), 'no stdin needed for start');

clearLog();
const restartOk = serviceControl({ action: 'restart', sudoMethod: 'pkexec', det });
assert.equal(restartOk.ok, true);
assert.equal(restartOk.state, 'active');
assert.ok(readLog().some(l => l.startsWith('OP restart')), 'helper restart invoked');

// Helper failure surfaces stderr and never reports success.
clearLog();
process.env.DUMPBOX_TEST_HELPER_FAIL_SERVICE = '1';
const failed = serviceControl({ action: 'restart', sudoMethod: 'pkexec', det });
delete process.env.DUMPBOX_TEST_HELPER_FAIL_SERVICE;
assert.equal(failed.ok, false);
assert.match(failed.error, /systemctl restart/);
clearLog();

// No elevation method available → fail closed.
const noElev = serviceControl({ action: 'restart', sudoMethod: 'pkexec', det: { elevation: { methods: [] }, service: { systemdAvailable: true } } });
assert.equal(noElev.ok, false);
assert.match(noElev.error, /No elevation method/);

// Missing helper fails closed before any operation runs.
const savedPath = process.env.DUMPBOX_TEST_HELPER_PATH;
process.env.DUMPBOX_TEST_HELPER_PATH = path.join(tmp, 'no-such-helper');
process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '0';
clearLog();
const missingOk = serviceControl({ action: 'start', sudoMethod: 'pkexec', det });
assert.equal(missingOk.ok, false);
assert.match(missingOk.error, /helper unavailable/);
assert.equal(readLog().length, 0, 'no helper spawn attempt when helper is missing');
process.env.DUMPBOX_TEST_HELPER_PATH = savedPath;
process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '1';

// Elevated children must not inherit app environment secrets (verified on the
// actual spawn override boundary, not by mocking serviceControl).
clearLog();
process.env.DUMPBOX_TEST_SAMPLE_SECRET = 'shh-do-not-inherit';
const withSecret = serviceControl({ action: 'reload', sudoMethod: 'pkexec', det });
delete process.env.DUMPBOX_TEST_SAMPLE_SECRET;
assert.equal(withSecret.ok, true);
const envLines = readLog().filter(l => l.includes('ENV_SECRET'));
assert.ok(envLines.length > 0, 'spawn override observed helper calls');
assert.ok(envLines.every(l => l.includes('ENV_SECRET <unset>')), `secret env leaked into helper environment: ${envLines.join(' | ')}`);

// sanitizedEnv direct unit checks.
{
  process.env.TEST_APP_SECRET_TOMBSTONE = 'shh';
  const env = sanitizedEnv();
  assert.ok(env.PATH && env.LANG === 'C' && env.HOME && env.TMPDIR);
  assert.equal(env.TEST_APP_SECRET_TOMBSTONE, undefined, 'secret env leaked into helper environment');
  delete process.env.TEST_APP_SECRET_TOMBSTONE;
}

// No helper scripts are ever created in the app data directory.
assert.deepEqual(fs.readdirSync(tmp).filter(name => /smb-(enable|service)-/.test(name)), [], 'no script files may be created in app data dir');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('SMB service control tests passed: whitelist, helper gating, fixed ops, state verification, env sanitization.');
