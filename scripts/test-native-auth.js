#!/usr/bin/env node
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
async function request(base, route, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${route}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, headers: response.headers, json: await response.json() };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-native-auth-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'), DUMPBOX_SYSTEMD_UNIT: 'dumpbox-isolated-test.service',
      DUMPBOX_SYSTEMD_SCOPE: 'user' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = ''; child.stdout.on('data', chunk => { logs += chunk; }); child.stderr.on('data', chunk => { logs += chunk; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/healthz`)).ok) { ready = true; break; } } catch {}
      if (child.exitCode !== null) throw new Error(`Isolated server exited early: ${logs}`);
      await pause(100);
    }
    assert.ok(ready, `Isolated server did not start: ${logs}`);
    const setup = await request(base, '/api/setup', { method: 'POST', body: { username: 'nativeadmin', password: 'native-pass-123' } });
    assert.equal(setup.status, 200);
    const db = new Database(path.join(data, 'dumpbox.db'));
    const passwordHash = await bcrypt.hash('native-user-pass-123', 4);
    db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at) VALUES(?,?,'USER',1,?,?)`)
      .run('nativeuser', passwordHash, 1024 ** 3, new Date().toISOString());
    assert.equal(db.pragma('user_version', { simple: true }), 36, 'native session schema migration applies');
    db.close();

    const meta = await request(base, '/api/v1/native/meta');
    assert.equal(meta.status, 200); assert.equal(meta.json.data.protocol, 'native-session-v1');
    const bad = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeadmin', password: 'wrong' } });
    assert.equal(bad.status, 401, 'invalid password rejected');
    assert.equal(bad.headers.get('set-cookie'), null, 'native auth does not issue browser cookies');
    const adminLogin = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeadmin', password: 'native-pass-123', deviceName: 'Test desktop' } });
    assert.equal(adminLogin.status, 200); assert.equal(adminLogin.json.data.user.role, 'ADMIN');
    assert.equal(adminLogin.headers.get('cache-control'), 'no-store');
    const adminAccess = adminLogin.json.data.accessToken, refresh = adminLogin.json.data.refreshToken;
    assert.match(adminAccess, /^dbx_nat_access_/); assert.match(refresh, /^dbx_nat_refresh_/);
    const adminCheck = await request(base, '/api/v1/admin/settings/features', { token: adminAccess });
    assert.equal(adminCheck.status, 200, 'native admin retains server-admin permissions');

    const userLogin = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-123' } });
    assert.equal(userLogin.status, 200); assert.equal(userLogin.json.data.user.role, 'USER');
    const denied = await request(base, '/api/v1/admin/settings/features', { token: userLogin.json.data.accessToken });
    assert.equal(denied.status, 403, 'native normal user is denied admin API');
    const sessions = await request(base, '/api/v1/native/sessions', { token: userLogin.json.data.accessToken });
    assert.equal(sessions.status, 200); assert.equal(sessions.json.data.length, 1);
    assert.equal(typeof sessions.json.data[0].id, 'string');
    assert.equal(JSON.stringify(sessions.json).includes(userLogin.json.data.refreshToken), false, 'session inventory never returns credentials');

    const expiryDb = new Database(path.join(data, 'dumpbox.db'));
    expiryDb.prepare('UPDATE native_sessions SET access_expires_at=? WHERE id=?').run(Date.now() - 1, sessions.json.data[0].id);
    expiryDb.close();
    const expired = await request(base, '/api/v1/native/sessions', { token: userLogin.json.data.accessToken });
    assert.equal(expired.status, 401, 'expired access token is rejected');
    const freshUser = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-123' } });
    const freshSessions = await request(base, '/api/v1/native/sessions', { token: freshUser.json.data.accessToken });
    const revoked = await request(base, `/api/v1/native/sessions/${freshSessions.json.data[0].id}`, {
      method: 'DELETE', token: freshUser.json.data.accessToken
    });
    assert.equal(revoked.status, 200, 'user can revoke a native device session');
    const revokedAgain = await request(base, '/api/v1/native/sessions', { token: freshUser.json.data.accessToken });
    assert.equal(revokedAgain.status, 401, 'device revocation invalidates its active access token');
    const adminRevocable = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-123', deviceName: 'Admin revoke target' } });
    const adminInventory = await request(base, '/api/v1/admin/users/2/native-sessions', { token: adminAccess });
    assert.equal(adminInventory.status, 200, 'admin can inspect native sessions');
    const targetSession = adminInventory.json.data.find(row => row.deviceName === 'Admin revoke target');
    assert.ok(targetSession, 'admin inventory identifies the selected device');
    const adminRevoke = await request(base, `/api/v1/admin/users/2/native-sessions/${targetSession.id}`, { method: 'DELETE', token: adminAccess });
    assert.equal(adminRevoke.status, 200, 'admin can revoke an individual native device');
    const adminRevokedAccess = await request(base, '/api/v1/native/sessions', { token: adminRevocable.json.data.accessToken });
    assert.equal(adminRevokedAccess.status, 401, 'admin device revocation invalidates access immediately');

    const raced = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-123', deviceName: 'Concurrent refresh target' } });
    const [raceA, raceB] = await Promise.all([
      request(base, '/api/v1/native/refresh', { method: 'POST', body: { refreshToken: raced.json.data.refreshToken } }),
      request(base, '/api/v1/native/refresh', { method: 'POST', body: { refreshToken: raced.json.data.refreshToken } })
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort(), [200, 401], 'concurrent rotation has one winner and detects reuse');
    const winner = raceA.status === 200 ? raceA : raceB;
    assert.equal((await request(base, '/api/v1/native/sessions', { token: winner.json.data.accessToken })).status, 401,
      'concurrent reuse revokes only the token family that raced');
    assert.equal((await request(base, '/api/v1/native/sessions', { token: userLogin.json.data.accessToken })).status, 401,
      'refresh replay cannot affect another device session');

    const rotated = await request(base, '/api/v1/native/refresh', { method: 'POST', body: { refreshToken: refresh } });
    assert.equal(rotated.status, 200); assert.notEqual(rotated.json.data.refreshToken, refresh, 'refresh token rotates');
    const oldAccess = await request(base, '/api/v1/admin/settings/features', { token: adminAccess });
    assert.equal(oldAccess.status, 401, 'old access token expires immediately when refresh rotates');
    const replay = await request(base, '/api/v1/native/refresh', { method: 'POST', body: { refreshToken: refresh } });
    assert.equal(replay.status, 401, 'reuse of consumed refresh token rejected');
    const revokedAccess = await request(base, '/api/v1/admin/settings/features', { token: rotated.json.data.accessToken });
    assert.equal(revokedAccess.status, 401, 'refresh reuse revokes the token family');

    const fresh = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-123' } });
    const logout = await request(base, '/api/v1/native/logout', { method: 'POST', token: fresh.json.data.accessToken });
    assert.equal(logout.status, 200);
    const afterLogout = await request(base, '/api/v1/native/sessions', { token: fresh.json.data.accessToken });
    assert.equal(afterLogout.status, 401, 'logout revokes access immediately');
    const unauthenticatedAdmin = await request(base, '/api/v1/admin/settings/features');
    assert.equal(unauthenticatedAdmin.status, 401, 'admin API requires authentication');
    assert.equal(logs.includes(adminLogin.json.data.accessToken), false, 'access tokens are absent from server logs');
    assert.equal(logs.includes(adminLogin.json.data.refreshToken), false, 'refresh tokens are absent from server logs');

    // AUD-DFG-01: native bearer principals may manage their own account through
    // the same gateway routes the web UI uses, but never admin routes or
    // another principal's data.
    const ownerLogin = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-123', deviceName: 'Account owner' } });
    assert.equal(ownerLogin.status, 200, `owner login: ${JSON.stringify(ownerLogin.json)}`);
    const ownerToken = ownerLogin.json.data.accessToken;
    assert.equal((await request(base, '/api/profile', { token: ownerToken })).status, 200, 'native can read own profile');
    const webdavCredentials = await request(base, '/api/webdav/credentials', { token: ownerToken });
    assert.equal(webdavCredentials.status, 200, 'native can list own WebDAV credentials');
    assert.ok(Array.isArray(webdavCredentials.json.credentials));
    const devices = await request(base, '/api/devices', { token: ownerToken });
    assert.equal(devices.status, 200, 'native can list own device credentials');
    assert.ok(Array.isArray(devices.json.devices));
    const browserSessions = await request(base, '/api/sessions', { token: ownerToken });
    assert.equal(browserSessions.status, 200, 'native can list own browser sessions');
    assert.ok(Array.isArray(browserSessions.json.sessions));

    // A device credential is deliberately not an account owner even when it
    // holds profile:write; session-only invariants remain enforced for it.
    const browserLogin = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nativeuser', password: 'native-user-pass-123' })
    });
    assert.equal(browserLogin.status, 200, 'browser login for device provisioning');
    const cookie = (browserLogin.headers.getSetCookie() || []).map(value => value.split(';')[0]).join('; ');
    const deviceCreate = await fetch(base + '/api/devices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, cookie },
      body: JSON.stringify({ name: 'Scoped device', scopes: ['profile:write', 'files:read'] })
    });
    const deviceCreateBody = await deviceCreate.text();
    assert.equal(deviceCreate.status, 201, `device provisioning: ${deviceCreateBody}`);
    const deviceToken = JSON.parse(deviceCreateBody).token;
    assert.match(String(deviceToken), /^dbx_dev_/, 'provisioned device token is returned once at creation');
    const scopedDenied = await request(base, '/api/profile/password', {
      method: 'POST', token: deviceToken,
      body: { currentPassword: 'native-user-pass-123', newPassword: 'never-accepted-123' }
    });
    assert.equal(scopedDenied.status, 403, 'device credential is denied account password change');

    const changed = await request(base, '/api/profile/password', {
      method: 'POST', token: ownerToken,
      body: { currentPassword: 'native-user-pass-123', newPassword: 'native-user-pass-456' }
    });
    assert.equal(changed.status, 200, `native password change: ${JSON.stringify(changed.json)}`);
    assert.equal((await request(base, '/api/profile', { token: ownerToken })).status, 401, 'password change revokes the acting native session');
    const relogin = await request(base, '/api/v1/native/login', { method: 'POST', body: { username: 'nativeuser', password: 'native-user-pass-456' } });
    assert.equal(relogin.status, 200, 'new password works after native change');

    console.log('Native auth integration tests passed: schema, bad credentials, cookie isolation, access/refresh rotation, replay revocation, logout, admin role checks, scoped native account management.');
  } catch (error) {
    console.error(error.stack || error); console.error(logs); process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(3000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
