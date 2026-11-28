'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// SMB logical layout: DUMP / FILES mapping + reconciler container behavior.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { StorageReconciler } = require('../backend/core/storage-reconciler');
const ownership = require('../backend/core/storage-ownership');

function tmpRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dumpbox-layout-${label}-`));
}

async function main() {
  // ---- 1. Pure mapping table ----
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: '@dump' }), 'u1/DUMP/x');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: '@dump/deep' }), 'u1/DUMP/deep/x');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: '' }), 'u1/FILES/x');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: '@smb' }), 'u1/FILES/x');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: '@smb/x' }), 'u1/FILES/x/x');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'x', storage_root: 'subtree', folder: 'Clients' }), 'u1/FILES/Clients/x');
  assert.equal(ownership.relPathForRow({ user_id: 2, stored_name: 'y', storage_root: 'subtree', folder: 'Clients/Acme' }), 'u2/FILES/Clients/Acme/y');
  assert.equal(ownership.relPathForRow({ user_id: 1, stored_name: 'z', storage_root: 'legacy', folder: 'x' }), 'z');
  assert.equal(ownership.isReservedTopLabel('DUMP'), true);
  assert.equal(ownership.isReservedTopLabel('FILES/a'), true);
  assert.equal(ownership.isReservedTopLabel('hi'), false);

  // ---- 2. Physical folder tree creation ----
  const ar = tmpRoot('tree');
  const u1 = ownership.ensureUserSubtree(ar, 1);
  ownership.ensurePhysicalFolderTree(ar, 1, 'Clients/Acme');
  assert.ok(fs.statSync(path.join(u1, 'FILES', 'Clients', 'Acme')).isDirectory());
  assert.equal(fs.statSync(path.join(u1, 'FILES', 'Clients', 'Acme')).mode & 0o777, 0o700);
  ownership.ensurePhysicalFolderTree(ar, 1, '@dump');
  assert.ok(fs.statSync(path.join(u1, 'DUMP')).isDirectory());
  assert.throws(() => {
    fs.symlinkSync(path.join(u1, 'FILES'), path.join(u1, 'FILES', 'link'), 'dir');
    ownership.ensurePhysicalFolderTree(ar, 1, 'link');
  }, /unsafe/);

  // ---- 3. Reconciler container scans ----
  const dir = tmpRoot('scan');
  const db = new Database(path.join(dir, 'reconcile.db'));
  configureConnection(db);
  const activeRoot = path.join(dir, 'active');
  fs.mkdirSync(activeRoot, { recursive: true });
  const auditEvents = [];
  const audit = { record: (_req, event) => { auditEvents.push(event); } };
  runMigrations(db);
  db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
    .run('recon-admin', 'test-hash', 'ADMIN', 1000000);

  fs.mkdirSync(path.join(activeRoot, 'u1', 'DUMP'), { recursive: true });
  fs.mkdirSync(path.join(activeRoot, 'u1', 'FILES', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(activeRoot, 'u1', 'FILES', 'Clients', 'Acme'), { recursive: true });
  fs.mkdirSync(path.join(activeRoot, 'u1', 'FILES', 'hi'), { recursive: true });
  const PAST = new Date(Date.now() - 10000);
  const age = file => fs.utimesSync(file, PAST, PAST);
  fs.writeFileSync(path.join(activeRoot, 'u1', 'DUMP', 'dump1.txt'), 'dump payload');
  fs.writeFileSync(path.join(activeRoot, 'u1', 'FILES', 'a.txt'), 'root of files');
  fs.writeFileSync(path.join(activeRoot, 'u1', 'FILES', 'sub', 'b.txt'), 'nested');
  fs.writeFileSync(path.join(activeRoot, 'u1', 'FILES', 'Clients', 'Acme', 'c.txt'), 'deep');
  fs.writeFileSync(path.join(activeRoot, 'smb-orphan.txt'), 'legacy flat');
  for (const rel of ['u1/DUMP/dump1.txt', 'u1/FILES/a.txt', 'u1/FILES/sub/b.txt', 'u1/FILES/Clients/Acme/c.txt', 'smb-orphan.txt']) {
    age(path.join(activeRoot, rel));
  }

  const reconciler = new StorageReconciler({ db, audit, activeRoot, intervalMs: 60 * 1000 });
  const summary = await reconciler.scan();

  const f = folder => db.prepare('SELECT * FROM files WHERE stored_name=?').get(folder);
  assert.equal(f('dump1.txt').folder, '@dump');
  assert.equal(f('dump1.txt').user_id, 1);
  assert.equal(f('a.txt').folder, '');
  assert.equal(f('b.txt').folder, 'sub');
  assert.equal(f('c.txt').folder, 'Clients/Acme');
  // Flat entries directly in the storage root are the pre-subtree legacy
  // layout: they are reported, never silently relocated into another user's
  // tree (a legacy row may belong to a non-admin user).
  assert.equal(f('smb-orphan.txt'), undefined, 'legacy flat entry is not registered');
  assert.ok(summary.skipped.some(rel => rel.includes('smb-orphan.txt')), 'legacy flat entry reported as skipped');

  const rows = db.prepare('SELECT path FROM folders').all().map(r => r.path);
  for (const expected of ['sub', 'Clients', 'Clients/Acme', 'hi']) {
    assert.ok(rows.includes(expected), `folder ${expected} registered`);
  }
  assert.ok(!rows.includes('@smb'), 'no internal @smb namespace rows');
  assert.ok(!rows.includes('DUMP'), 'DUMP container is not a folder row');
  assert.ok(!rows.includes('FILES'), 'FILES container is not a folder row');
  assert.ok(!rows.some(p => p.startsWith('FILES/')), 'no FILES-prefixed logical folders');

  // Idempotent repeat.
  const summary2 = await reconciler.scan();
  assert.equal(summary2.registered.length, 0, 'no duplicate registrations');

  // Directory rename inside FILES cascades (inode identity preserved).
  fs.renameSync(path.join(activeRoot, 'u1', 'FILES', 'sub'), path.join(activeRoot, 'u1', 'FILES', 'renamed'));
  const summary3 = await reconciler.scan();
  assert.equal(db.prepare('SELECT * FROM files WHERE stored_name=?').get('b.txt').folder, 'renamed');
  assert.ok(db.prepare('SELECT 1 FROM folders WHERE path=?').get('renamed'), 'renamed folder row exists');

  console.log('Storage layout tests passed (mapping + DUMP/FILES reconciler containers).');
  db.close();
  try { fs.chmodSync(path.join(activeRoot, 'u1'), 0o700); } catch {}
  try { fs.chmodSync(path.join(ar, 'u1'), 0o700); } catch {}
  try { fs.chmodSync(path.join(activeRoot, 'u1'), 0o700); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(ar, { recursive: true, force: true });
}

main().catch(error => { console.error(error); process.exit(1); });
