#!/usr/bin/env node
// Regression check: the generated share must include the VFS modules that are
// installed on the host, including when DumpBox runs in a container and the
// modules are only visible under DUMPBOX_HOST_ROOT.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildPerUserSmbConf } = require('../backend/core/smb-config');

const settings = {
  sharePath: '/storage/active',
  shareNameBase: 'dumpbox',
  runUser: 'testuser',
  servers: [{ username: 'testuser', userId: 1, runUser: 'testuser' }]
};

function build(hostRoot) {
  if (hostRoot) process.env.DUMPBOX_HOST_ROOT = hostRoot;
  else delete process.env.DUMPBOX_HOST_ROOT;
  const { text, error } = buildPerUserSmbConf(settings);
  assert.equal(error, undefined);
  return text;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-vfs-'));
const hostRoot = path.join(tmp, 'root');
const vfsDir = path.join(hostRoot, 'usr/lib/x86_64-linux-gnu/samba/vfs');
fs.mkdirSync(vfsDir, { recursive: true });
for (const name of ['streams_xattr', 'recycle']) fs.writeFileSync(path.join(vfsDir, name + '.so'), '');

const withHostModules = build(hostRoot);
assert.match(withHostModules, /^ {3}vfs objects = streams_xattr recycle$/m);
assert.match(withHostModules, /^ {3}recycle:repository = \/storage\/active\/\.recycle-u1$/m);
console.log('PASS: host VFS modules under DUMPBOX_HOST_ROOT are emitted');

// One share per account: the alias share is no longer generated.
assert.doesNotMatch(withHostModules, /\[dumpbox-files-/);
assert.equal((withHostModules.match(/\[dumpbox-testuser\]/g) || []).length, 1);
console.log('PASS: exactly one share is generated per account');

// The test host has real Samba modules installed, so pin the streams module to
// a missing path to simulate a host that only provides recycle.
process.env.DUMPBOX_TEST_VFS_STREAMS_XATTR_PATH = path.join(tmp, 'missing-streams.so');
const recycleOnly = build(hostRoot);
assert.match(recycleOnly, /^ {3}vfs objects = recycle$/m);
console.log('PASS: only installed modules are emitted');

process.env.DUMPBOX_TEST_VFS_RECYCLE_PATH = path.join(tmp, 'missing-recycle.so');
const none = build('');
assert.doesNotMatch(none, /vfs objects/);
console.log('PASS: no vfs objects line when no module is available');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('All checks passed');
