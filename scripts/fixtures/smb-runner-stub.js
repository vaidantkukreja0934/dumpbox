'use strict';

/**
 * Test-only SMB host-runner stub. Simulates a provisioned Samba host for
 * isolated integration tests (never used in production). Behavior is driven
 * by the `DUMPBOX_TEST_SMB_RUNNER_MODE` env var: "ok" (default, all host
 * steps succeed), "testparm-fail", "add-fail", or "perm-denied".
 *
 * Stateful: accounts added via `smbpasswd -a` are remembered so `pdbedit -L`
 * lists them afterwards (mirrors a real host for idempotency checks).
 */

const path = require('node:path');

const addedUsers = new Set();

function fail(code, stderr) {
  return { code, stdout: '', stderr: stderr || 'simulated failure' };
}

function run(cmd, args, opts) {
  const mode = process.env.DUMPBOX_TEST_SMB_RUNNER_MODE || 'ok';
  const base = path.basename(cmd);
  if (cmd === 'sh') {
    const script = (args || []).join(' ');
    const match = /command -v\s+([A-Za-z0-9_.-]+)/.exec(script);
    if (match) return { code: 0, stdout: `/usr/bin/${match[1]}\n`, stderr: '' };
    return fail(2, `unexpected sh script in stub: ${script}`);
  }
  if (base === 'testparm') {
    if (mode === 'testparm-fail') return fail(1, 'testparm: invalid config (simulated)');
    return { code: 0, stdout: 'Load smb config files from staging\nProcessing section "[dumpbox-alice]"\n', stderr: '' };
  }
  if (base === 'smbpasswd') {
    if (mode === 'perm-denied') return fail(1, 'smbpasswd: permission denied (simulated)');
    const input = (opts && opts.input) || '';
    if (!input.includes('\n')) return fail(2, 'smbpasswd: expected password on stdin (simulated)');
    const add = args.indexOf('-a');
    if (add !== -1) {
      // Real smbpasswd syntax: smbpasswd -a [-s] <username> (the -s flag
      // reads the password from stdin; it is not the username).
      const raw = args[add + 1];
      const username = raw === '-s' ? args[add + 2] : raw;
      if (!username) return fail(2, 'smbpasswd: missing username (simulated)');
      if (mode === 'add-fail') return fail(1, `smbpasswd: failed to add ${username} (simulated)`);
      addedUsers.add(username);
      return { code: 0, stdout: `Added user ${username}.\n`, stderr: '' };
    }
    const remove = args.indexOf('-x');
    if (remove !== -1) {
      const username = args[remove + 1];
      addedUsers.delete(username);
      return { code: 0, stdout: `Deleted user ${username}.\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }
  if (base === 'systemctl' || base === 'smbcontrol') {
    if (mode === 'reload-fail') return fail(1, 'systemctl: reload failed (simulated)');
    return { code: 0, stdout: '', stderr: '' };
  }
  if (base === 'pdbedit') {
    if (mode === 'pdbedit-fail') return fail(1, 'pdbedit: could not list accounts (simulated)');
    const lines = ['existinghostuser:1001:Existing Host User'];
    for (const u of addedUsers) lines.push(`${u}:1002:${u}`);
    return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' };
  }
  if (base === 'ls' || base === 'test') {
    return { code: 0, stdout: '', stderr: '' };
  }
  return fail(127, `unexpected command in stub: ${cmd} ${(args || []).join(' ')}`);
}

module.exports = { run };