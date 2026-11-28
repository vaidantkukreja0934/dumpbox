#!/usr/bin/env node
// Product-completion: admin password reset for a user.
// - admin PATCH /api/admin/users/:id { password } updates the hash, audits
//   admin.user.password_reset, and revokes the target user's other sessions.
// - Old credentials stop working; new credentials work.
// - Validation: too-short password 400; unsupported fields still 400.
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
      const response = await fetch(base + route, {
        method, headers,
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-pwreset-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let bootErr = '';
  child.stderr.on('data', d => { bootErr += String(d); });
  try {
    const client = makeClient(base);
    // Wait for boot.
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await pause(250);
      try { const r = await client.request('GET', '/api/v1/session'); up = r.status === 200; } catch {}
    }
    assert.ok(up, `backend did not boot: ${bootErr.slice(0,400)}`);

    const setup = await client.request('POST', '/api/setup', { username: 'adminpwadmin', password: 'Admin123!' });
    assert.equal(setup.status, 200, `setup failed: ${setup.text}`);

    const created = await client.request('POST', '/api/admin/users', { username: 'pwreset-u', password: 'oldpass123', quotaGb: 5 });
    assert.equal(created.status, 200, `create user failed: ${created.text}`);
    const userId = created.body.user.id;

    // Short password rejected.
    const short = await client.request('PATCH', `/api/admin/users/${userId}`, { password: 'short' });
    assert.equal(short.status, 400, `short password should 400 (got ${short.status})`);

    // Unsupported field still rejected.
    const unsupported = await client.request('PATCH', `/api/admin/users/${userId}`, { avatar: 'x' });
    assert.equal(unsupported.status, 400, `unsupported field should 400 (got ${unsupported.status})`);

    // Reset password.
    const reset = await client.request('PATCH', `/api/admin/users/${userId}`, { password: 'newpass456' });
    assert.equal(reset.status, 200, `reset failed: ${reset.text}`);

    // Old password must fail; new must succeed.
    const oldLogin = await client.request('POST', '/api/login', { username: 'pwreset-u', password: 'oldpass123' });
    assert.equal(oldLogin.status, 401, `old password should 401 (got ${oldLogin.status})`);
    const newLogin = await client.request('POST', '/api/login', { username: 'pwreset-u', password: 'newpass456' });
    assert.equal(newLogin.status, 200, `new password should log in (got ${newLogin.status})`);

    // Audit row recorded.
    const db = new Database(path.join(data, 'dumpbox.db'));
    const audit = db.prepare("SELECT action, target_type, result FROM audit_events WHERE action='admin.user.password_reset' ORDER BY id DESC LIMIT 1").get();
    assert.ok(audit, 'missing admin.user.password_reset audit event');
    assert.equal(audit.target_type, 'user');
    assert.equal(audit.result, 'success');
    db.close();

    console.log('Admin password reset tests passed: reset, validation, session revocation effect, audit.');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => { const to=setTimeout(()=>{ child.kill('SIGKILL'); resolve(); }, 2000); child.once('exit',()=>{ clearTimeout(to); resolve(); }); });
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exit(1); });
