'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeInterfaces,
  buildSmbConf,
  buildPerUserSmbConf,
  defaultTrustedBinding,
  resolveTrustedBinding
} = require('../backend/core/smb-config');

const root = path.join(__dirname, '..');
const unsafeEmptyBinding = /^\s*interfaces\s*=\s*$/m;
const sharePath = '/tmp/opencode/smb-interface-safety/active';

const empty = normalizeInterfaces([]);
assert.ok(empty.error, 'an empty interface list must be rejected');
assert.match(empty.error, /No trusted SMB interface/i);
console.log('PASS empty interface list is rejected');

const single = buildSmbConf({ sharePath, interfaces: [] });
assert.ok(single.error, 'single-share config must fail closed on an empty list');
assert.equal(single.text, '');
const perUser = buildPerUserSmbConf({ sharePath, interfaces: [], servers: {} });
assert.ok(perUser.error, 'per-user config must fail closed on an empty list');
assert.equal(perUser.text, '');
console.log('PASS both config generators fail closed for an empty interface list');

const explicit = buildSmbConf({ sharePath, interfaces: ['127.0.0.1', '192.168.1.0/24'] });
assert.equal(explicit.error, undefined, JSON.stringify(explicit));
assert.match(explicit.text, /interfaces = 127\.0\.0\.1 192\.168\.1\.0\/24/);
assert.equal(unsafeEmptyBinding.test(explicit.text), false);
console.log('PASS explicit trusted interfaces generate a non-empty binding');

const hostInterfaces = [
  { name: 'lo', addresses: [{ address: '127.0.0.1' }] },
  { name: 'eth0', addresses: [{ address: '192.168.1.20' }] },
  { name: 'docker0', addresses: [{ address: '172.17.0.1' }] }
];
const automatic = defaultTrustedBinding(hostInterfaces);
assert.equal(automatic.ok, true);
assert.ok(automatic.binding.includes('127.0.0.1'));
assert.ok(automatic.binding.includes('192.168.1.20'));
assert.equal(automatic.binding.includes('172.17.0.1'), false);
const automaticConf = buildSmbConf({ sharePath, interfaces: automatic.binding });
assert.equal(automaticConf.error, undefined);
assert.equal(unsafeEmptyBinding.test(automaticConf.text), false);
console.log('PASS automatic discovery resolves trusted interfaces and skips virtual/public ones');

const noBinding = resolveTrustedBinding([], hostInterfaces);
assert.equal(noBinding.ok, false);
assert.match(noBinding.error, /No trusted interface/i);
console.log('PASS automatic discovery with no trusted binding fails closed');

const publicBinding = resolveTrustedBinding(['8.8.8.0/24'], hostInterfaces);
assert.equal(publicBinding.ok, false);
assert.match(publicBinding.error, /public internet/i);
const invalid = normalizeInterfaces(['not an interface!']);
assert.ok(invalid.error);
console.log('PASS public and invalid interface entries are rejected');

const controller = fs.readFileSync(path.join(root, 'backend/core/smb-controller.js'), 'utf8');
assert.match(controller, /s\.smbInterfaces\.length > 0/);
assert.match(controller, /defaultTrustedBinding\(hostInterfaces\)/);
const helper = fs.readFileSync(path.join(root, 'scripts/set-smb-interfaces.js'), 'utf8');
assert.match(helper, /smbInterfaces: null/);
assert.equal(helper.includes('smbInterfaces: []'), false);
console.log('PASS controller and --automatic helper never persist an empty binding list');

const { execFileSync } = require('node:child_process');
const legacyDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'smb-legacy-'));
fs.writeFileSync(path.join(legacyDir, 'server-settings.json'), JSON.stringify({ smbInterfaces: [] }));
const legacy = JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts/set-smb-interfaces.js'), '--show'], {
  env: { ...process.env, DUMPBOX_DATA_DIR: legacyDir }, encoding: 'utf8'
}));
assert.deepStrictEqual(legacy.smbInterfaces, []);
console.log('PASS legacy persisted empty-list settings are accepted as automatic');
