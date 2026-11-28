'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discoverMounts, configuredRootStatus, hostCapabilities, unescapeMountField } = require('../backend/core/host-adapter');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-host-adapter-'));
try {
  const mountPoint = path.join(temp, 'media with space');
  fs.mkdirSync(mountPoint);
  const mountInfo = path.join(temp, 'mountinfo');
  fs.writeFileSync(mountInfo, `42 1 0:99 / ${mountPoint.replace(/ /g, '\\040')} rw,relatime - cifs //nas/media rw,vers=3.1.1\n43 1 0:88 / ${temp} rw - ext4 /dev/loop0 rw\n`);
  const result = discoverMounts({ platform: 'linux', mountInfoPath: mountInfo });
  assert.equal(result.supported, true);
  assert.equal(result.mounts.length, 2);
  assert.equal(result.mounts[0].mountPoint, mountPoint);
  assert.equal(result.mounts[0].network, true);
  assert.equal(typeof result.mounts[0].availableBytes, 'number');
  assert.equal(unescapeMountField('folder\\040name'), 'folder name');
  assert.equal(discoverMounts({ platform: 'darwin' }).supported, false);

  const link = path.join(temp, 'linked-root');
  fs.symlinkSync(mountPoint, link);
  const roots = configuredRootStatus([
    { name: 'Media', path: mountPoint },
    { name: 'Unsafe', path: link },
    { name: 'Missing', path: path.join(temp, 'missing') }
  ]);
  assert.equal(roots[0].available, true);
  assert.equal(roots[1].errorCode, 'SYMLINK_ROOT');
  assert.equal(roots[2].errorCode, 'UNAVAILABLE');
  assert.equal(hostCapabilities({ platform: 'darwin' }).hostMutation, 'not-implemented');
  console.log('Host adapter tests passed: Linux mount parsing, capacity, network volumes, root validation, and unsupported-platform reporting.');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
