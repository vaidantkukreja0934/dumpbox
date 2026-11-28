#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveSambaRunAccount } = require(path.join(__dirname, '..', 'backend/core/smb-account'));

let passed = 0;
const pass = () => { passed += 1; };

function runCase(overrides = {}) {
  return resolveSambaRunAccount({
    configuredUsername: 'CHARLIE',
    userId: 1,
    activeRoot: '/tmp/dumpbox-smb-account-active',
    passwdPath: '/tmp/dumpbox-smb-account-passwd',
    ...overrides,
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-account-'));
const passwdPath = path.join(tmp, 'passwd');
fs.writeFileSync(passwdPath, [
  'root:x:0:0:root:/root:/bin/bash',
  'charlie:x:1000:1000:Test User,,,:/srv/users/charlie:/bin/bash',
  'someuser:x:1001:1001:Some User:/srv/users/someuser:/bin/bash',
  '',
].join('\n'));

const activeRoot = path.join(tmp, 'active');
fs.mkdirSync(path.join(activeRoot, 'u1'), { recursive: true });
fs.mkdirSync(path.join(activeRoot, 'u2'), { recursive: true });

fs.mkdirSync(path.join(activeRoot, 'u3'), { recursive: true });
const owners = {
  [path.join(activeRoot, 'u1')]: { uid: 1000, gid: 1000 },
  [path.join(activeRoot, 'u2')]: { uid: 1002, gid: 1002 },
  [path.join(activeRoot, 'u3')]: { uid: 1001, gid: 1001 },
};
const ownerOf = target => {
  if (!owners[target]) { const error = new Error(`ENOENT: no such file or directory, stat '${target}'`); error.code = 'ENOENT'; throw error; }
  return owners[target];
};

// 1. Lowercased configured username resolves to the intended account.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf });
  assert.equal(result.ok, true);
  assert.equal(result.username, 'charlie');
  assert.equal(result.uid, 1000);
  assert.equal(result.gid, 1000);
  assert.equal(result.used, 'lower');
  assert.deepEqual(result.storageOwner, { uid: 1000, gid: 1000 });
  pass();
}

// 2. Explicit override wins (and validates against storage ownership).
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, userId: 3, override: 'someuser' });
  assert.equal(result.ok, true);
  assert.equal(result.username, 'someuser');
  assert.equal(result.used, 'override');
  pass();
}

// 2b. Explicit override still fails on ownership mismatch.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, override: 'someuser' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Ownership mismatch/);
  pass();
}

// 3. Root is rejected as a forced identity.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, override: 'root' });
  assert.equal(result.ok, false);
  assert.match(result.error, /root/);
  pass();
}

// 4. Unknown configured user fails safely.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, configuredUsername: 'missinguser' });
  assert.equal(result.ok, false);
  assert.match(result.error, /No Unix account/);
  pass();
}

// 5. UID/GID mismatch fails safely.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, userId: 2 });
  assert.equal(result.ok, false);
  assert.match(result.error, /Ownership mismatch/);
  pass();
}

// 6. Missing storage subtree fails safely.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, userId: 9 });
  assert.equal(result.ok, false);
  assert.match(result.error, /not accessible for ownership validation/);
  pass();
}

// 7. Invalid user id fails.
{
  const result = runCase({ passwdPath, activeRoot, ownerOf, userId: 0 });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid DumpBox user id/);
  pass();
}

// 8. Exact-case username wins over lowercase when present.
{
  fs.writeFileSync(passwdPath, [
    'root:x:0:0:root:/root:/bin/bash',
    'charlie:x:1000:1000:Test User,,,:/srv/users/charlie:/bin/bash',
    'CHARLIE:x:1002:1002:Exact user:/srv/users/charlie:/bin/bash',
    '',
  ].join('\n'));
  const result = runCase({ passwdPath, activeRoot, ownerOf, userId: 2, configuredUsername: 'CHARLIE' });
  assert.equal(result.ok, true);
  assert.equal(result.username, 'CHARLIE');
  assert.equal(result.used, 'exact');
  pass();
}

console.log(`SMB account resolution tests passed: ${passed}/9`);
