'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * SMB generated-rule equivalence tests.
 *
 * Proves the generated Samba configuration maps each configured DumpBox
 * account to exactly its own private subtree — and that disabled/unknown/
 * revoked accounts, traversal attempts and guest/fallback settings cannot
 * broaden access. Pure source-level checks: no host Samba is touched.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-equiv-'));
process.env.DUMPBOX_DATA_DIR = path.join(tmpRoot, 'data');
process.env.DUMPBOX_STORAGE_DIR = path.join(tmpRoot, 'storage');

const { buildPerUserSmbConf, SMB_USERNAME_RE } = require('../backend/core/smb-config');
const smb = require('../backend/core/smb-controller');
const settings = require('../backend/core/server-settings');

function fakeDb(users) {
  return {
    prepare() {
      return {
        all() { return users.slice(); },
        get() { return null; }
      };
    }
  };
}

const db = fakeDb([
  { id: 1, username: 'alice', enabled: 1 },
  { id: 2, username: 'bob', enabled: 1 },
  { id: 3, username: 'carol', enabled: 0 }
]);

const ACTIVE = path.join(tmpRoot, 'active');
fs.mkdirSync(ACTIVE, { recursive: true });

// --- 1. one user maps only to that user's subtree -------------------------
const one = buildPerUserSmbConf({
  sharePath: ACTIVE,
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  runUser: 'dumpbox',
  servers: [{ username: 'alice', userId: 1 }]
});
assert.equal(one.error, undefined);
assert.ok(one.text.includes('[dumpbox-alice]'), 'share block for alice');
assert.ok(one.text.includes('path = ' + path.join(ACTIVE, 'u1')), 'alice share path = ACTIVE/u1');
assert.ok(/valid users = alice\b/.test(one.text), 'valid users = alice only');
const primaryBlock = one.text.split('[dumpbox-files-alice]')[0];
assert.equal((primaryBlock.match(/valid users =/g) || []).length, 1, 'exactly one valid-users line in primary share');
assert.ok(one.text.includes('[dumpbox-files-alice]'), 'fresh alias share present');
assert.ok(/\[dumpbox-files-alice\][^[]*valid users = alice\b/.test(one.text), 'alias share keeps the same valid user');
assert.ok(!one.text.includes('bob'), 'bob not referenced');

// --- 2. two users never cross --------------------------------------------
const two = buildPerUserSmbConf({
  sharePath: ACTIVE,
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  runUser: 'dumpbox',
  servers: [
    { username: 'alice', userId: 1 },
    { username: 'bob', userId: 2 }
  ]
});
assert.equal(two.error, undefined);
const aliceBlock = two.text.split('[dumpbox-bob]')[0];
assert.ok(aliceBlock.includes('[dumpbox-alice]'), 'alice block present');
assert.ok(aliceBlock.includes('valid users = alice'), 'alice block lists alice only');
assert.ok(!aliceBlock.includes('bob'), 'alice block never lists bob');
assert.ok(two.text.includes('[dumpbox-bob]'), 'bob block present');
const bobBlock = two.text.split('[dumpbox-bob]')[1].split(/\n\[/)[0];
assert.ok(bobBlock.includes('valid users = bob'), 'bob block lists bob only');
assert.ok(!bobBlock.includes('alice'), 'bob block never lists alice');
assert.ok(two.text.includes('path = ' + path.join(ACTIVE, 'u2')), 'bob share path = ACTIVE/u2');

// --- 3. disabled users are not retained -----------------------------------
settings.save({ smbUsers: [
  { username: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
  { username: 'bob', createdAt: '2026-01-01T00:00:00.000Z' },
  { username: 'carol', createdAt: '2026-01-01T00:00:00.000Z' }
] });
const shares = smb.smbSharesForUsers(db, ACTIVE);
const shareUsers = shares.map(s => s.username).sort();
assert.deepEqual(shareUsers, ['alice', 'bob'], 'disabled carol excluded from shares');
const desc = smb.describeUsers(db);
assert.deepEqual(desc.disabled, ['carol'], 'disabled list reported');

// --- 4. unknown users fail closed -----------------------------------------
settings.save({ smbUsers: [
  { username: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
  { username: 'ghost', createdAt: '2026-01-01T00:00:00.000Z' }
] });
const shares2 = smb.smbSharesForUsers(db, ACTIVE);
assert.deepEqual(shares2.map(s => s.username), ['alice'], 'unknown ghost never mapped');
const desc2 = smb.describeUsers(db);
assert.ok(desc2.unknown.includes('ghost'), 'unknown reported');

// --- 5. traversal / unsafe path escape rejected ---------------------------
assert.ok(buildPerUserSmbConf({ sharePath: 'relative', servers: [] }).error, 'relative root rejected');
const badSegment = buildPerUserSmbConf({
  sharePath: ACTIVE,
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  servers: [{ username: 'alice', userId: -1 }]
});
assert.ok(badSegment.error, 'negative user id rejected');
const badUser = buildPerUserSmbConf({
  sharePath: ACTIVE,
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  servers: [{ username: '..', userId: 1 }]
});
assert.ok(badUser.error, 'traversal username rejected');
assert.equal(SMB_USERNAME_RE.test('alice'), true);
assert.equal(SMB_USERNAME_RE.test('../../x'), false);

// --- 6. no guest/default/fallback broadening -------------------------------
const confText = two.text;
assert.ok(confText.includes('map to guest = Never'), 'guest mapping disabled');
assert.ok(confText.includes('guest ok = no'), 'no guest share');
assert.ok(confText.includes('security = user'), 'user security');
assert.ok(!/include\s*=/.test(confText), 'no include fallback');
assert.ok(!/\[global\][\s\S]*\[dumpbox\]/.test(confText), 'no shared root-level share');

// --- 7. revocation + regeneration are consistent --------------------------
smb.queueSmbRevocation(db, 'bob', 'revoked by administrator');
let cfg = settings.get();
assert.ok(cfg.smbPendingRevocations.some(r => r.username === 'bob'), 'revocation queued');
settings.save({ smbUsers: cfg.smbUsers.filter(u => u.username !== 'bob') });
assert.ok(!smb.smbSharesForUsers(db, ACTIVE).some(s => s.username === 'bob'), 'bob removed from regenerated shares');
const regenerated = buildPerUserSmbConf({
  sharePath: ACTIVE,
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  runUser: 'dumpbox',
  servers: smb.smbSharesForUsers(db, ACTIVE).map(s => ({ username: s.username, userId: s.userId }))
});
assert.ok(!regenerated.text.includes('bob'), 'regenerated config has no bob share');

// --- 8. portability: no personal machine details --------------------------
const hostname = os.hostname().toLowerCase();
assert.ok(!confText.toLowerCase().includes(hostname), 'no hostname embedded');
assert.ok(!confText.includes('@'), 'no user@host');
assert.ok(!confText.match(/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g)
  .some(ip => ip !== '127.0.0.1'), 'no unexpected IP literals');
assert.ok(!confText.toLowerCase().includes('password'), 'no password material');
assert.ok(!confText.toLowerCase().includes('secret'), 'no secret material');
assert.ok(!confText.toLowerCase().includes('tailscale'), 'no tailscale references');
assert.ok(!confText.toLowerCase().includes('.ts.net'), 'no tailnet names');

// --- global-only config still valid when no users --------------------------
const none = buildPerUserSmbConf({
  sharePath: ACTIVE,
  shareNameBase: 'dumpbox',
  interfaces: ['127.0.0.1'],
  runUser: 'dumpbox',
  servers: []
});
assert.equal(none.error, undefined);
assert.ok(none.text.includes('[global]'), 'global section present');
assert.ok(!/\[\w/.test(none.text.replace('[global]', '')), 'no share blocks when no users');

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log('SMB rule-equivalence tests passed: per-user share mapping, isolation, disabled/revoked/unknown handling, traversal rejection, guest-free defaults, portability.');
