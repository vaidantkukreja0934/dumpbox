'use strict';

/**
 * Test-only project-quota host-runner stub. Simulates a host with project
 * quotas enabled for isolated integration tests (never used in production).
 * Mode via DUMPBOX_TEST_HOST_RUNNER_MODE: "ok" (default), "chattr-fail",
 * "setquota-fail", "repquota-null".
 */

const path = require('node:path');

function fail(code, stderr) {
  return { code, stdout: '', stderr: stderr || 'simulated failure' };
}

function run(cmd, args) {
  const mode = process.env.DUMPBOX_TEST_HOST_RUNNER_MODE || 'ok';
  const base = path.basename(cmd);
  if (base === 'chattr') {
    if (mode === 'chattr-fail') return fail(1, 'chattr: Operation not permitted (simulated)');
    return { code: 0, stdout: '', stderr: '' };
  }
  if (base === 'lsattr') {
    if (mode === 'chattr-fail') return fail(1, 'lsattr: No such file (simulated)');
    // args like ["-dp", "/some/path"]
    return { code: 0, stdout: '0 p---------------- /some/path\n', stderr: '' };
  }
  if (base === 'setquota') {
    if (mode === 'setquota-fail') return fail(1, 'setquota: quota not enabled (simulated)');
    return { code: 0, stdout: '', stderr: '' };
  }
  if (base === 'repquota') {
    if (mode === 'repquota-null') return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: '*** Report for project quotas on device /dev/sim\n', stderr: '' };
  }
  return fail(127, `unexpected command in stub: ${cmd} ${(args || []).join(' ')}`);
}

module.exports = { run };