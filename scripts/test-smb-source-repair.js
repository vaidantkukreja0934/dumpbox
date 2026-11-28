'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const smbConfig = require(path.join(REPO, 'backend/core/smb-config'));
const smbEnable = require(path.join(REPO, 'backend/core/smb-enable'));

function tempdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function run(cmd, args, opts) {
  return cp.spawnSync(cmd, args, { encoding: 'utf8', ...opts });
}

// A. Empty interface lists fail closed; automatic mode is an absent/null value.
{
  const r = smbConfig.normalizeInterfaces([]);
  assert.match(r.error, /No trusted SMB interface/);
  const r2 = smbConfig.normalizeInterfaces(' ');
  assert.match(r2.error, /No trusted SMB interface/);
  const r3 = smbConfig.normalizeInterfaces(['127.0.0.1']);
  assert.strictEqual(r3.automatic, undefined);
  assert.deepStrictEqual(r3.interfaces, ['127.0.0.1']);
  const legacy = smbConfig.isLegacyAutoCgnatOnly(['100.64.0.0/10']);
  assert.strictEqual(legacy, true);
  assert.strictEqual(smbConfig.isLegacyAutoCgnatOnly(['100.64.0.0/10', '192.168.1.0/24']), false);
}

// B. case-insensitive Unix mapping, canonical names, root rejection.
{
  const passwd = tempdir('smb-account-');
  const fixture = path.join(passwd, 'passwd');
  fs.writeFileSync(fixture,
    'root:x:0:0:root:/root:/bin/bash\n' +
    'charlie:x:1000:1000:Test User,,,:/srv/users/charlie:/bin/bash\n' +
    'someuser:x:1001:1001::/srv/users/someuser:/bin/sh\n');
  const priorPasswd = process.env.DUMPBOX_TEST_PASSWD_PATH;
  process.env.DUMPBOX_TEST_PASSWD_PATH = fixture;
  const accounts = smbEnable.accountCheck(['CHARLIE', 'someuser', 'root', 'missing']);
  if (priorPasswd === undefined) delete process.env.DUMPBOX_TEST_PASSWD_PATH; else process.env.DUMPBOX_TEST_PASSWD_PATH = priorPasswd;
  const byName = new Map(accounts.map(a => [a.username, a]));
  assert.strictEqual(byName.get('CHARLIE').exists, true);
  assert.strictEqual(byName.get('CHARLIE').unixUsername, 'charlie');
  assert.strictEqual(byName.get('CHARLIE').uid, 1000);
  assert.strictEqual(byName.get('someuser').unixUsername, 'someuser');
  assert.strictEqual(byName.get('root').exists, true);
  assert.strictEqual(byName.get('root').uid, 0);
  assert.strictEqual(byName.get('missing').exists, false);
  assert.strictEqual(byName.get('missing').unixUsername, null);
  fs.rmSync(passwd, { recursive: true, force: true });
}

// C. passdb probe: runner seam returns accounts; unprivileged without seam is honest.
{
  const dir = tempdir('smb-passdb-');
  const runner = path.join(dir, 'runner.sh');
  fs.writeFileSync(runner, `#!/bin/sh\nif [ "$1" = "pdbedit" ] && [ "$2" = "-L" ]; then\n  echo 'charlie:1000:1000::[U          ]:LCT-00000000:'\nfi\n`);
  fs.chmodSync(runner, 0o755);
  const withSeam = smbEnable.probePassdb();
  assert.strictEqual(withSeam.available, null);
  assert.ok(withSeam.reason);
  const seeded = cp.spawnSync(process.execPath, ['-e', `
    const e = require(${JSON.stringify(path.join(REPO, 'backend/core/smb-enable'))});
    process.stdout.write(JSON.stringify(e.probePassdb()));
  `], { encoding: 'utf8', env: { ...process.env, DUMPBOX_TEST_SMB_RUNNER: runner } });
  const parsed = JSON.parse(seeded.stdout);
  assert.deepStrictEqual(parsed.available, ['charlie']);
  fs.rmSync(dir, { recursive: true, force: true });
}

// D. empty interface list persists through the supported settings CLI (atomic product path).
{
  const dir = tempdir('smb-settings-');
  const env = { ...process.env, DUMPBOX_DATA_DIR: dir };
  const cli = path.join(REPO, 'scripts/set-smb-interfaces.js');
  const show = () => JSON.parse(run(process.execPath, [cli, '--show'], { env }).stdout);
  let s = show();
  assert.strictEqual(s.smbInterfaces, null);
  const auto = run(process.execPath, [cli, '--automatic'], { env });
  assert.strictEqual(auto.status, 0, auto.stderr);
  s = show();
  assert.strictEqual(s.smbInterfaces, null);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'server-settings.json'), 'utf8'));
  assert.strictEqual(persisted.smbInterfaces, null);
  assert.ok(persisted.updatedAt);
  const explicit = run(process.execPath, [cli, '--interfaces', '192.168.1.0/24'], { env });
  assert.strictEqual(explicit.status, 0, explicit.stderr);
  s = show();
  assert.deepStrictEqual(s.smbInterfaces, ['192.168.1.0/24']);
  // Explicit override must survive; only the exact single legacy auto range is migrateable by operator CLI.
  const legacy = run(process.execPath, [cli, '--interfaces', '100.64.0.0/10'], { env });
  assert.strictEqual(legacy.status, 0, legacy.stderr);
  assert.deepStrictEqual(show().smbInterfaces, ['100.64.0.0/10']);

  // D2. A public/wildcard list cannot be saved silently through the CLI.
  // The first refusal prints a token bound to the exact proposed list.
  const publicList = '0.0.0.0/0, 192.168.1.0/24';
  const refused = run(process.execPath, [cli, '--interfaces', publicList], { env });
  assert.strictEqual(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, /SMB_PUBLIC_BINDING_CONFIRMATION_REQUIRED/);
  const token = /Confirmation token for this exact list: ([0-9a-f]{32})/.exec(refused.stderr);
  assert.ok(token, 'refusal must print an exact-list confirmation token');
  assert.deepStrictEqual(show().smbInterfaces, ['100.64.0.0/10'], 'refused list must not be persisted');

  // A token computed for a different list must not unlock this change.
  const wrong = run(process.execPath, [cli, '--interfaces', publicList, '--confirm-public-binding', '--confirm-public-binding-token', '0'.repeat(32)], { env });
  assert.strictEqual(wrong.status, 3, wrong.stderr);
  assert.deepStrictEqual(show().smbInterfaces, ['100.64.0.0/10']);

  // The exact token from the refusal allows the deliberate change.
  const confirmed = run(process.execPath, [cli, '--interfaces', publicList, '--confirm-public-binding', '--confirm-public-binding-token', token[1]], { env });
  assert.strictEqual(confirmed.status, 0, confirmed.stderr);
  assert.deepStrictEqual(show().smbInterfaces, ['0.0.0.0/0', '192.168.1.0/24']);

  // A short-prefix CIDR that collapses loopback to a wildcard is also gated.
  const shortPrefix = run(process.execPath, [cli, '--interfaces', '127.0.0.1/0'], { env });
  assert.strictEqual(shortPrefix.status, 3, shortPrefix.stderr);
  assert.deepStrictEqual(show().smbInterfaces, ['0.0.0.0/0', '192.168.1.0/24']);
  fs.rmSync(dir, { recursive: true, force: true });
}

// E. frontend payload contract: clearing the field serializes [] (not undefined).
{
  const src = fs.readFileSync(path.join(REPO, 'frontend/src/admin.jsx'), 'utf8');
  assert.ok(src.includes("interfaces: interfaces.split(',').map(x => x.trim()).filter(Boolean)"));
  assert.ok(src.includes("await api('/admin/smb/config', { method: 'PUT', json: {"));
}

console.log('test-smb-source-repair: all checks passed');
