'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  md4,
  ntHash,
  isValidInterface,
  normalizeInterfaces,
  buildSmbConf,
  buildPerUserSmbConf,
  isSafeSharedFolderPath,
  shareNameForFolder,
  SMB_PROTOCOL_MIN
} = require('../backend/core/smb-config');

// Use deterministic probe files so optional Samba modules on the host do not
// change the generated configuration this test expects.
const vfsFixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-config-vfs-'));
const streamsProbe = path.join(vfsFixtureDir, 'streams_xattr.so');
const recycleProbe = path.join(vfsFixtureDir, 'recycle.so');
fs.writeFileSync(streamsProbe, '');
fs.writeFileSync(recycleProbe, '');
process.env.DUMPBOX_TEST_VFS_STREAMS_XATTR_PATH = streamsProbe;
process.env.DUMPBOX_TEST_VFS_RECYCLE_PATH = recycleProbe;
process.on('exit', () => {
  delete process.env.DUMPBOX_TEST_VFS_STREAMS_XATTR_PATH;
  delete process.env.DUMPBOX_TEST_VFS_RECYCLE_PATH;
  fs.rmSync(vfsFixtureDir, { recursive: true, force: true });
});

// Known vectors (RFC 1320-adjacent / Samba-documented).
assert.equal(md4(Buffer.alloc(0)).toString('hex'), '31d6cfe0d16ae931b73c59d7e0c089c0', 'MD4 empty vector');
assert.equal(ntHash('password'), '8846F7EAEE8FB117AD06BDD830B7586C', 'NT hash of "password"');

assert.equal(isValidInterface('127.0.0.1'), true);
assert.equal(isValidInterface('192.168.1.0/24'), true);
assert.equal(isValidInterface('eth0'), true);
assert.equal(isValidInterface('enp1s0'), true);
assert.equal(isValidInterface('::1'), true);
assert.equal(isValidInterface('fd7a:115c:a1e0::1'), true);
assert.equal(isValidInterface('999.1.1.1'), false);
assert.equal(isValidInterface('300.1.1.1'), false);
assert.equal(isValidInterface(''), false);
assert.equal(isValidInterface('..'), false);

const list = normalizeInterfaces([' 127.0.0.1 ', 'eth0', '127.0.0.1', '::1']);
assert.deepEqual(list.interfaces, ['127.0.0.1', 'eth0', '::1'], 'dedupe + trim');
assert.ok(normalizeInterfaces('').error.includes('No trusted SMB interface'), 'empty list is rejected (never binds all interfaces)');
assert.ok(normalizeInterfaces([]).error.includes('No trusted SMB interface'), 'empty array is rejected');
assert.equal(normalizeInterfaces(['bad/interface']).error.includes('Invalid'), true);
assert.ok(normalizeInterfaces(Array.from({ length: 40 }, (_, i) => 'eth' + i)).error.includes('No more than'), 'interface cap');

const conf = buildSmbConf({
  sharePath: '/tmp/dumpbox-storage',
  shareName: 'dumpbox',
  interfaces: ['127.0.0.1'],
  runUser: 'dumpbox',
  users: ['alice'],
  serverString: 'DumpBox NAS'
});
assert.equal(conf.error, undefined);
assert.ok(conf.text.includes('security = user'));
assert.ok(conf.text.includes('server min protocol = ' + SMB_PROTOCOL_MIN));
assert.ok(conf.text.includes('smb encrypt = required'));
assert.ok(conf.text.includes('bind interfaces only = yes'));
assert.ok(conf.text.includes('interfaces = 127.0.0.1'));
assert.ok(conf.text.includes('path = /tmp/dumpbox-storage'));
assert.ok(conf.text.includes('valid users = alice'));
assert.ok(conf.text.includes('force user = dumpbox'));
assert.ok(conf.text.includes('create mask = 0600'));
assert.ok(conf.text.includes('guest ok = no'));
assert.equal(conf.text.includes('server min protocol = SMB1'), false, 'no SMB1');

assert.ok(buildSmbConf({ sharePath: 'relative', interfaces: ['127.0.0.1'] }).error, 'absolute path required');
assert.ok(buildSmbConf({ sharePath: '/tmp/x', shareName: 'bad name!', interfaces: ['127.0.0.1'] }).error, 'share name constrained');


// ---- Shared-folder (folder-tree picker) configuration ----
assert.equal(isSafeSharedFolderPath('Photos'), true);
assert.equal(isSafeSharedFolderPath('Photos/2024 Trip'), true);
assert.equal(isSafeSharedFolderPath(''), false);
assert.equal(isSafeSharedFolderPath('/etc'), false);
assert.equal(isSafeSharedFolderPath('a/../b'), false);
assert.equal(isSafeSharedFolderPath('a/./b'), false);
assert.equal(isSafeSharedFolderPath('@smb/x'), false);
assert.equal(isSafeSharedFolderPath('a\\b'), false);
assert.equal(shareNameForFolder('dumpbox', 'Photos/2024 Trip'), 'dumpbox-Photos-2024-Trip');
assert.ok(shareNameForFolder('dumpbox', 'x'.repeat(80)).length <= 32, 'derived share names are capped at 32 characters');

const sharedBase = {
  sharePath: '/tmp/dumpbox-storage',
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  runUser: 'dumpbox',
  servers: [{ username: 'alice', userId: 1 }, { username: 'bob', userId: 2 }]
};
const shared = buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'dumpbox-Photos', path: '/tmp/dumpbox-storage/u1/FILES/Photos', readOnly: true, validUsers: ['alice', 'bob'], comment: 'Holiday photos' }
] });
assert.equal(shared.error, undefined);
assert.ok(shared.text.includes('[dumpbox-Photos]'));
assert.ok(shared.text.includes('path = /tmp/dumpbox-storage/u1/FILES/Photos'));
assert.ok(shared.text.includes('read only = yes'));
assert.ok(shared.text.includes('valid users = alice bob'));
assert.ok(shared.text.includes('guest ok = no'));
assert.ok(shared.text.includes('force user = dumpbox'));
assert.ok(shared.text.includes('recycle:repository = /tmp/dumpbox-storage/.recycle-shared-dumpbox-Photos'));

// Apple client compatibility: ADS/xattrs must stay on the same physical
// tree, and a fresh share name lets clients drop a stale cached definition.
{
  fs.writeFileSync(streamsProbe, '');
  process.env.DUMPBOX_TEST_VFS_STREAMS_XATTR_PATH = streamsProbe;
  const appleShared = buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
    { name: 'dumpbox-Photos', path: '/tmp/dumpbox-storage/u1/FILES/Photos', readOnly: true, validUsers: ['alice', 'bob'], comment: 'Holiday photos' }
  ] });
  assert.equal(appleShared.error, undefined);
  const text = appleShared.text;
  assert.ok(text.includes('vfs objects = streams_xattr recycle'), `Apple streams_xattr + recycle chain emitted; got: ${text.split('\n').filter(line => line.includes('vfs objects')).join(' | ')}`);
  assert.ok(text.includes('[dumpbox-files-alice]'), 'fresh client share name for alice');
  assert.ok(text.includes('[dumpbox-files-bob]'), 'fresh client share name for bob');
  const lines = text.split('\n');
  const aliasStart = lines.indexOf('[dumpbox-files-alice]');
  const next = lines.findIndex((line, i) => i > aliasStart && /^\[/.test(line));
  const aliasBlock = lines.slice(aliasStart, next === -1 ? undefined : next).join('\n');
  assert.ok(aliasBlock.includes('path = /tmp/dumpbox-storage/u1'), 'alias share maps to the same u1 root');
  assert.ok(aliasBlock.includes('read only = no'), 'alias share is writable');
  assert.ok(aliasBlock.includes('valid users = alice'), 'alias share keeps authentication');
  fs.unlinkSync(streamsProbe);
  delete process.env.DUMPBOX_TEST_VFS_STREAMS_XATTR_PATH;
}

const writable = buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'dumpbox-Drafts', path: '/tmp/dumpbox-storage/u1/FILES/Drafts', readOnly: false, validUsers: ['alice'] }
] });
assert.equal(writable.error, undefined);
assert.ok(writable.text.includes('read only = no'));
// Effective read-only policy: the read-only section is enforced for every
// listed user, while the owner's personal share for the same physical tree
// stays read-write (owner access — documented, not a bypass for others).
{
  const merged = buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
    { name: 'dumpbox-Photos', path: '/tmp/dumpbox-storage/u1/FILES/Photos', readOnly: true, validUsers: ['alice', 'bob'] },
  ]});
  const section = merged.text.split('\n');
  const roIdx = section.indexOf('[dumpbox-Photos]');
  const block = section.slice(roIdx, section.indexOf('[', roIdx + 1)).join('\n');
  assert.ok(block.includes('read only = yes'), 'read-only section enforced for readers');
  assert.ok(block.includes('valid users = alice bob'));
  // The owning personal share for u1 stays read-write by design.
  const ownerIdx = section.indexOf('[dumpbox-alice]');
  const ownerBlock = section.slice(ownerIdx, section.indexOf('[', ownerIdx + 1)).join('\n');
  assert.ok(ownerBlock.includes('read only = no'), 'owner personal share remains writable (documented)');
  assert.ok(ownerBlock.includes('path = /tmp/dumpbox-storage/u1'));
}

// Fail closed: duplicate names, escaped paths, unknown users, missing users.
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'same', path: '/tmp/dumpbox-storage/u1/a', validUsers: ['alice'] },
  { name: 'SAME', path: '/tmp/dumpbox-storage/u1/b', validUsers: ['alice'] }
] }).error, 'duplicate share names rejected');
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'escape', path: '/tmp/elsewhere', validUsers: ['alice'] }
] }).error, 'paths outside the storage root rejected');
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'escape', path: '/tmp/dumpbox-storage/../../etc', validUsers: ['alice'] }
] }).error, 'traversal rejected');
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'nobody', path: '/tmp/dumpbox-storage/u1/a', validUsers: ['mallory'] }
] }).error, 'users without an SMB account rejected');
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'nobody', path: '/tmp/dumpbox-storage/u1/a', validUsers: [] }
] }).error, 'shares without valid users rejected');
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: [
  { name: 'bad name!', path: '/tmp/dumpbox-storage/u1/a', validUsers: ['alice'] }
] }).error, 'unsafe share names rejected');
assert.ok(buildPerUserSmbConf({ ...sharedBase, sharedFolders: Array.from({ length: 51 }, (_, i) => (
  { name: 'f' + i, path: `/tmp/dumpbox-storage/u1/f${i}`, validUsers: ['alice'] }
)) }).error, 'shared folder cap enforced');

console.log('SMB config tests passed: MD4/NT hash vectors, interface validation, share configuration generation, and shared-folder safety.');
