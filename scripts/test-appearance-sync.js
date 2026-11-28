#!/usr/bin/env node
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/* Server-synced appearance profile and uploaded font storage. */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer(); server.unref();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function jar() {
  const cookies = new Map();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    absorb: response => {
      for (const raw of response.headers.getSetCookie?.() || []) {
        const [pair] = raw.split(';');
        const index = pair.indexOf('=');
        if (index > 0) cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
    }
  };
}

async function call(base, cookies, route, { method = 'GET', body, headers = {}, raw } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(cookies.header() ? { Cookie: cookies.header() } : {}),
      Origin: base,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined)
  });
  cookies.absorb(response);
  const type = response.headers.get('content-type') || '';
  return {
    status: response.status,
    headers: response.headers,
    json: type.includes('json') ? await response.json() : null,
    bytes: type.includes('json') ? null : Buffer.from(await response.arrayBuffer())
  };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-appearance-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_SYSTEMD_UNIT: 'dumpbox-isolated-test.service', DUMPBOX_SYSTEMD_SCOPE: 'user'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });

  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/healthz`)).ok) { ready = true; break; } } catch {}
      if (child.exitCode !== null) throw new Error(`Isolated server exited early: ${logs}`);
      await pause(100);
    }
    assert.ok(ready, `Isolated server did not start: ${logs}`);

    const admin = jar();
    const setup = await call(base, admin, '/api/setup', { method: 'POST', body: { username: 'appearanceadmin', password: 'appearance-pass-123' } });
    assert.equal(setup.status, 200, JSON.stringify(setup.json));

    // Default: no profile yet.
    const empty = await call(base, admin, '/api/appearance');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { profile: null, version: 0, updatedAt: null });

    const profile = { skin: 'obsidian', theme: 'light', acc: { light: '#112233' }, sbw: 300, customFonts: [] };
    const first = await call(base, admin, '/api/appearance', { method: 'PUT', body: { profile, version: 0 } });
    assert.equal(first.status, 200);
    assert.equal(first.json.version, 1);
    assert.deepEqual(first.json.profile, profile);

    const roundTrip = await call(base, admin, '/api/appearance');
    assert.equal(roundTrip.json.version, 1);
    assert.deepEqual(roundTrip.json.profile, profile);

    // Optimistic concurrency: a stale version is rejected with the current value.
    const stale = await call(base, admin, '/api/appearance', { method: 'PUT', body: { profile: { ...profile, sbw: 320 }, version: 0 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.version, 1);
    assert.deepEqual(stale.json.profile, profile);

    const accepted = await call(base, admin, '/api/appearance', { method: 'PUT', body: { profile: { ...profile, sbw: 320 }, version: 1 } });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.version, 2);

    assert.equal((await call(base, admin, '/api/appearance', { method: 'PUT', body: { profile: [] } })).status, 400);
    assert.equal((await call(base, admin, '/api/appearance', { method: 'PUT', body: { profile: { pad: 'x'.repeat(70000) } } })).status, 413);

    // A second account must not see or overwrite the first account's profile.
    const other = jar();
    const create = await call(base, admin, '/api/admin/users', { method: 'POST', body: { username: 'appearanceuser', password: 'appearance-pass-456', role: 'USER' } });
    assert.ok([200, 201].includes(create.status), JSON.stringify(create.json));
    const login = await call(base, other, '/api/login', { method: 'POST', body: { username: 'appearanceuser', password: 'appearance-pass-456' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    assert.equal((await call(base, other, '/api/appearance')).json.profile, null);

    // Font upload: signature must match the declared extension.
    const fontBytes = Buffer.concat([Buffer.from('wOF2', 'latin1'), crypto.randomBytes(64)]);
    const header = { 'Content-Type': 'font/woff2', 'X-DumpBox-Font-Name': encodeURIComponent('Test Display.woff2') };
    const uploaded = await call(base, admin, '/api/appearance/fonts', { method: 'POST', body: null, raw: fontBytes, headers: header });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.json));
    assert.equal(uploaded.json.name, 'Test Display.woff2');
    assert.equal(uploaded.json.ext, 'woff2');
    assert.match(uploaded.json.id, /^[a-f0-9]{8}$/);

    const list = await call(base, admin, '/api/appearance/fonts');
    assert.equal(list.json.fonts.length, 1);
    assert.equal(list.json.fonts[0].id, uploaded.json.id);

    const file = await call(base, admin, `/api/appearance/fonts/${uploaded.json.id}/file`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'font/woff2');
    assert.ok(file.bytes.equals(fontBytes));

    // Wrong signature for the declared type, and traversal-shaped ids.
    const mismatch = await call(base, admin, '/api/appearance/fonts', {
      method: 'POST', body: null, raw: Buffer.from('not a font at all'),
      headers: { 'Content-Type': 'font/woff2', 'X-DumpBox-Font-Name': encodeURIComponent('Broken.woff2') }
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await call(base, admin, '/api/appearance/fonts/..%2F..%2Fetc/file')).status, 404);

    // Another user cannot read or delete this font.
    assert.equal((await call(base, other, `/api/appearance/fonts/${uploaded.json.id}/file`)).status, 404);
    assert.equal((await call(base, other, `/api/appearance/fonts/${uploaded.json.id}`, { method: 'DELETE' })).status, 404);

    const fontDir = path.join(data, 'fonts', 'u1');
    assert.ok(fs.existsSync(path.join(fontDir, `${uploaded.json.id}.woff2`)));
    const removed = await call(base, admin, `/api/appearance/fonts/${uploaded.json.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal((await call(base, admin, '/api/appearance/fonts')).json.fonts.length, 0);
    assert.ok(!fs.existsSync(path.join(fontDir, `${uploaded.json.id}.woff2`)));

    // Removing the account removes its font binaries too.
    const secondFont = await call(base, other, '/api/appearance/fonts', {
      method: 'POST', body: null, raw: fontBytes, headers: header
    });
    assert.equal(secondFont.status, 201, JSON.stringify(secondFont.json));
    const otherId = (await call(base, admin, '/api/admin/users')).json.users.find(user => user.username === 'appearanceuser')?.id;
    assert.ok(otherId, 'second user id is discoverable by the admin');
    const deleted = await call(base, admin, `/api/admin/users/${otherId}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    assert.ok(!fs.existsSync(path.join(data, 'fonts', `u${otherId}`)), 'font directory removed with the account');

    console.log('Appearance sync tests passed: profile versioning, per-user isolation, font upload/serve/delete, signature validation, account cleanup.');
  } finally {
    child.kill('SIGTERM');
    await pause(300);
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
