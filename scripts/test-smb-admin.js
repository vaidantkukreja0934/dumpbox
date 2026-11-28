#!/usr/bin/env node
// P3/P6: SMB admin config persistence (enable/disable/preconfigure), user lifecycle,
// and revocation semantics against a real disposable backend (cookie session).
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer(); server.unref();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function makeClient(base) {
  let cookie = '';
  return {
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) {
        headers.Origin = base;
      }
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const t0=Date.now();
      const response = await fetch(base + route, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : init.body,
        signal: AbortSignal.timeout(10000)
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text };
    }
  };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-admin-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  // The backend's run-user resolver checks /etc/passwd and subtree ownership.
  // Point it at a fixture where both test SMB users map to the real process
  // account (which owns the disposable storage tree), so generation succeeds.
  const passwdPath = path.join(root, 'passwd');
  const smbdPath = path.join(root, 'smbd');
  fs.writeFileSync(smbdPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const me = os.userInfo();
  fs.writeFileSync(passwdPath,
    `smbadmin:*:${me.uid}:${me.gid}::/home/${me.username}:/bin/bash\n` +
    `smbuser:*:${me.uid}:${me.gid}::/home/${me.username}:/bin/bash\n`, 'utf8');
  // Fixture host Samba config declaring an unrelated share ([Movies]): daemon-
  // wide start/restart must be refused; reload stays available.
  const mainConfPath = path.join(root, 'smb.conf');
  fs.writeFileSync(mainConfPath,
    '[global]\n   workgroup = WORKGROUP\n   server string = Test host\n[Movies]\n   path = /tmp/movies\n   read only = yes\n', 'utf8');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_SMB_RUN_USER: os.userInfo().username,
      DUMPBOX_TEST_PASSWD_PATH: passwdPath,
      DUMPBOX_TEST_SMB_DAEMONS: smbdPath,
      DUMPBOX_TEST_SYSTEMCTL_PRESENT: '1',
      DUMPBOX_TEST_SMB_MAIN_CONF: mainConfPath,
      DUMPBOX_TEST_SMB_RUNNER: path.join(ROOT, 'scripts/fixtures/smb-enable-runner-stub.js'),
      DUMPBOX_TEST_HELPER_PATH: path.join(ROOT, 'backend/helper/dumpbox-smb-helper'),
      DUMPBOX_TEST_HELPER_FORCE_OK: '1',
      DUMPBOX_TEST_HELPER_SPAWN: path.join(ROOT, 'scripts/fixtures/smb-helper-spawn-stub.js'),
      DUMPBOX_TEST_HELPER_LOG: path.join(root, 'helper.log'),
      DUMPBOX_TEST_HELPER_METHODS: 'pkexec',
      DUMPBOX_TEST_HELPER_HOST_ACCOUNTS: process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS || 'smbuser' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = ''; child.stdout.on('data', chunk => { logs += chunk; }); child.stderr.on('data', chunk => { logs += chunk; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/api/v1/session`)).ok) { ready = true; break; } } catch {}
      if (child.exitCode !== null) throw new Error(`Isolated server exited early: ${logs}`);
      await pause(100);
    }
    assert.ok(ready, `Isolated server did not start: ${logs}`);

    const admin = makeClient(base);
    const setup = await admin.request('POST', '/api/setup', { username: 'smbadmin', password: 'smb-admin-pass-123' });
    assert.equal(setup.status, 200);
    const login = await admin.request('POST', '/api/login', { username: 'smbadmin', password: 'smb-admin-pass-123' });
    assert.equal(login.status, 200);

    const db = new Database(path.join(data, 'dumpbox.db'));
    const passwordHash = await bcrypt.hash('smb-user-pass-123', 4);
    db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at) VALUES(?,?,'USER',1,?,?)`)
      .run('smbuser', passwordHash, 1024 ** 3, new Date().toISOString());
    const uid = db.prepare('SELECT id FROM users WHERE username=?').get('smbuser').id;
    db.close();

    let res;
    // Preconfigure while disabled (enable=false) must be allowed and persisted.
    res = await admin.request('PUT', '/api/admin/smb/config', { enabled: false, interfaces: ['127.0.0.1'], shareName: 'dumpbox' });
    assert.equal(res.status, 200, `preconfig failed: ${res.text}`);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.status, 200);
    assert.equal(res.body.smb.enabled, false);
    assert.deepEqual(res.body.smb.interfaces, ['127.0.0.1']);
    assert.equal(res.body.smb.shareName, 'dumpbox');

    // Enable; status must reflect backend-confirmed state.
    res = await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['127.0.0.1'], shareName: 'dumpbox' });
    assert.equal(res.status, 200);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.body.smb.enabled, true);

    // Disable again (the UI regression from audit C2).
    res = await admin.request('PUT', '/api/admin/smb/config', { enabled: false, interfaces: ['127.0.0.1'], shareName: 'dumpbox' });
    assert.equal(res.status, 200);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.body.smb.enabled, false);

    // Invalid interface list must fail with 400 and leave state intact.
    res = await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['not a valid interface!!'], shareName: 'dumpbox' });
    assert.equal(res.status, 400);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.body.smb.enabled, false);

    // Non-admin cannot touch SMB admin endpoints.
    const user = makeClient(base);
    const ulogin = await user.request('POST', '/api/login', { username: 'smbuser', password: 'smb-user-pass-123' });
    assert.equal(ulogin.status, 200);
    res = await user.request('GET', '/api/admin/smb/status');
    assert.equal(res.status, 403);

    // Configure an SMB user (existing account only), then delete the account and revoke it.
    res = await admin.request('PUT', '/api/admin/smb/users', { username: 'smbuser', password: 'smb-user-pass-123' });
    assert.equal(res.status, 200, `user add failed: ${res.text}`);
    const added = res.body.smb.users.configured.find(u => u.username === 'smbuser');
    assert.ok(added, 'configured user missing after add');
    assert.ok(Number.isFinite(Date.parse(added.createdAt)), 'createdAt missing');
    assert.equal('ntHash' in added, false, 'NT hash must not be persisted in configured users');
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.ok(res.body.smb.users.configured.some(u => u.username === 'smbuser'));

    // ---- Folder tree + shared folders (folder-tree picker backend) ----
    const dbTree = new Database(path.join(data, 'dumpbox.db'));
    const adminId = dbTree.prepare('SELECT id FROM users WHERE username=?').get('smbadmin').id;
    dbTree.close();
    const adminRoot = path.join(storage, 'active', 'u' + adminId, 'FILES');
    fs.mkdirSync(path.join(storage, 'active', 'u' + uid), { recursive: true });
    fs.mkdirSync(path.join(adminRoot, 'Photos', 'Trip'), { recursive: true });
    fs.mkdirSync(path.join(adminRoot, 'Docs'), { recursive: true });
    fs.writeFileSync(path.join(adminRoot, 'notes.txt'), 'not a folder');

    res = await admin.request('GET', '/api/admin/smb/folders');
    assert.equal(res.status, 200, `folder tree failed: ${res.text}`);
    const tree = res.body.tree;
    assert.equal(tree.path, '');
    assert.equal(tree.root.shared, true);
    assert.ok(tree.root.shareName.startsWith('dumpbox-'), 'root share name is the account share');
    assert.deepEqual(tree.entries.map(e => e.name).sort(), ['Docs', 'Photos'], 'only real folders are listed');
    assert.ok(tree.users.includes('smbuser'), 'tree lists share users');
    const photos = tree.entries.find(e => e.name === 'Photos');
    assert.equal(photos.shared, false);
    assert.ok(photos.previewShareName.startsWith('dumpbox-Photos'));

    // Nested listing + traversal / symlink protection.
    res = await admin.request('GET', '/api/admin/smb/folders?path=Photos');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.tree.entries.map(e => e.name), ['Trip']);
    assert.equal(res.body.tree.parent, '');
    res = await admin.request('GET', '/api/admin/smb/folders?path=../../etc');
    assert.equal(res.status, 400);
    res = await admin.request('GET', '/api/admin/smb/folders?path=' + encodeURIComponent('@smb'));
    assert.equal(res.status, 400);
    res = await admin.request('GET', '/api/admin/smb/folders?path=Missing');
    assert.equal(res.status, 404);
    res = await user.request('GET', '/api/admin/smb/folders');
    assert.equal(res.status, 403, 'non-admins cannot read the folder tree');

    // Publish a shared folder, verify persistence + status + validation errors.
    res = await admin.request('PUT', '/api/admin/smb/config', {
      enabled: false, interfaces: ['127.0.0.1'], shareName: 'dumpbox',
      description: 'Test NAS', sharedFolders: [{ path: 'Photos', readOnly: true }],
    });
    assert.equal(res.status, 200, `shared folder save failed: ${res.text}`);
    assert.equal(res.body.smb.description, 'Test NAS');
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.body.smb.sharedFolderOwner, 'smbadmin');
    const liveShared = res.body.smb.sharedFolders.find(entry => entry.path === 'Photos');
    assert.ok(liveShared, 'resolved shared folder missing from status');
    assert.equal(liveShared.readOnly, true);
    assert.equal(liveShared.exists, true);
    assert.ok(liveShared.shareName.startsWith('dumpbox-Photos'));
    res = await admin.request('GET', '/api/admin/smb/folders');
    assert.equal(res.body.tree.entries.find(e => e.name === 'Photos').shared, true);
    assert.ok(res.body.tree.entries.find(e => e.name === 'Photos').shareName.startsWith('dumpbox-Photos'));
    res = await admin.request('GET', '/api/admin/smb/conf-preview');
    assert.equal(res.status, 200, `conf preview failed: ${res.text}`);
    assert.ok(res.body.text.includes('[dumpbox-Photos]'), 'shared folder section generated');
    assert.ok(res.body.text.includes('path = ' + path.join(adminRoot, 'Photos')));
    assert.ok(res.body.text.includes('read only = yes'));
    assert.ok(res.body.text.includes('valid users = smbuser'));

    res = await admin.request('PUT', '/api/admin/smb/config', { sharedFolders: [{ path: '../etc', readOnly: true }] });
    assert.equal(res.status, 400, 'unsafe shared folder rejected');
    res = await admin.request('PUT', '/api/admin/smb/config', { sharedFolders: [{ path: 'Missing', readOnly: true }] });
    assert.equal(res.status, 400, 'missing folder rejected');
    res = await admin.request('PUT', '/api/admin/smb/config', { description: 'x'.repeat(121) });
    assert.equal(res.status, 400, 'over-long description rejected');

    // Health check is admin-only and returns structured checks.
    res = await admin.request('GET', '/api/admin/smb/health');
    assert.equal(res.status, 200, `health failed: ${res.text}`);
    assert.ok(Array.isArray(res.body.health.checks) && res.body.health.checks.length > 0);
    assert.ok(res.body.health.checks.every(check => ['ok', 'warn', 'fail', 'skip'].includes(check.status)));
    assert.ok(res.body.health.checks.some(check => check.id === 'config' && check.status === 'ok' && /1 extra folder share/.test(check.detail)));
    assert.equal(res.body.health.checks.find(check => check.id === 'shared-folders'), undefined, 'no missing shared folders reported');
    res = await user.request('GET', '/api/admin/smb/health');
    assert.equal(res.status, 403);

    // Service control requires explicit confirmation and a whitelisted action.
    res = await admin.request('POST', '/api/admin/smb/service', { action: 'restart', sudoMethod: 'direct' });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'CONFIRM_REQUIRED');
    res = await admin.request('POST', '/api/admin/smb/service', { action: 'purge', sudoMethod: 'direct', confirm: true });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INVALID_ACTION');
    res = await admin.request('POST', '/api/admin/smb/service', { action: 'restart', sudoMethod: 'nope', confirm: true });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'INVALID_SUDO_METHOD');
    // Unrelated host shares ([Movies]) must gate daemon-wide actions.
    res = await admin.request('POST', '/api/admin/smb/service', { action: 'restart', sudoMethod: 'direct', confirm: true });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'UNRELATED_SHARES_PRESENT');
    assert.deepEqual(res.body.shares, ['Movies']);
    res = await admin.request('POST', '/api/admin/smb/service', { action: 'start', sudoMethod: 'direct', confirm: true });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'UNRELATED_SHARES_PRESENT');
    res = await user.request('POST', '/api/admin/smb/service', { action: 'restart', sudoMethod: 'direct', confirm: true });
    assert.equal(res.status, 403, 'non-admins cannot control the service');

    // Clear the shared-folder config so later assertions see a clean state.
    res = await admin.request('PUT', '/api/admin/smb/config', { description: null, sharedFolders: [] });
    assert.equal(res.status, 200);

    const db2 = new Database(path.join(data, 'dumpbox.db'));
    db2.prepare('DELETE FROM users WHERE id=?').run(uid);
    db2.close();
    res = await admin.request('DELETE', '/api/admin/smb/users/' + encodeURIComponent('smbuser'));
    assert.equal(res.status, 200);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.body.smb.users.configured.some(u => u.username === 'smbuser'), false);
    assert.ok(res.body.smb.revocations.some(r => r.username === 'smbuser'), 'revoked SMB user must appear in the revocation queue');

    // Account deletion must automatically enqueue an SMB revocation.
    const passwordHash2 = await bcrypt.hash('smb-user2-pass-123', 4);
    const db3 = new Database(path.join(data, 'dumpbox.db'));
    db3.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at) VALUES(?,?,'USER',1,?,?)`)
      .run('smbuser2', passwordHash2, 1024 ** 3, new Date().toISOString());
    const uid2 = db3.prepare('SELECT id FROM users WHERE username=?').get('smbuser2').id;
    db3.close();
    res = await admin.request('PUT', '/api/admin/smb/users', { username: 'smbuser2', password: 'smb-user2-pass-123' });
    assert.equal(res.status, 200, `user2 add failed: ${res.text}`);
    res = await admin.request('DELETE', '/api/admin/users/' + uid2);
    assert.equal(res.status, 200, `admin user delete failed: ${res.text}`);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.ok(res.body.smb.revocations.some(r => r.username === 'smbuser2'), 'account deletion must enqueue SMB revocation');

    // Enable-status exposes plan + last attempt + journal (read-only).
    res = await admin.request('GET', '/api/admin/smb/enable-status');
    assert.equal(res.status, 200, `enable-status failed: ${res.text}`);
    assert.ok(Array.isArray(res.body.plan.steps) && res.body.plan.steps.length > 0, 'enable-status must return a step plan');
    assert.ok('lastAttempt' in res.body && 'journal' in res.body, 'enable-status must return lastAttempt + journal');
    assert.ok(res.body.detect && res.body.detect.os && res.body.detect.helper, 'enable-status must return detect snapshot');

    // Onboarding state: read via status, update, validate, revert for future tests.
    res = await admin.request('GET', '/api/admin/smb/status');
    const onboardingBefore = res.body.smb.onboardingCompleted;
    res = await admin.request('PUT', '/api/admin/smb/onboarding', { completed: true });
    assert.equal(res.status, 200, `onboarding mark failed: ${res.text}`);
    res = await admin.request('GET', '/api/admin/smb/status');
    assert.equal(res.body.smb.onboardingCompleted, true, 'onboarding flag must persist');
    res = await admin.request('PUT', '/api/admin/smb/onboarding', { completed: 'yes' });
    assert.equal(res.status, 400, 'onboarding must reject non-boolean');
    res = await admin.request('PUT', '/api/admin/smb/onboarding', { completed: onboardingBefore === true });
    assert.equal(res.status, 200, 'onboarding restore failed');

    console.log('SMB admin tests passed: enable/disable/preconfigure, invalid config rejection, role gate, user add/revoke, account-delete revocation, folder tree, shared folders, health, service gating, enable-status and onboarding.');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => { const to=setTimeout(()=>{ child.kill('SIGKILL'); resolve(); }, 2000); child.once('exit',()=>{ clearTimeout(to); resolve(); }); });
  }
})().catch(err => { console.error(err); process.exit(1); });
