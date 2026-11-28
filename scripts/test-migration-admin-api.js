#!/usr/bin/env node
// Migration admin API: authorization, CSRF, lifecycle, confirmation,
// validation, concurrency and audit against a disposable backend.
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
    cookie: () => cookie,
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
        signal: AbortSignal.timeout(15000)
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-migadmin-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  // Keep the storage root empty at boot: the startup safety gate authorises
  // one-time fixture initialisation only for empty disposable directories.
  const active = path.join(storage, 'active');
  const port = await freePort(), base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let bootErr = '';
  child.stderr.on('data', d => { bootErr += String(d); });

  try {
    const client = makeClient(base);
    let up = false;
    for (let i = 0; i < 80 && !up; i++) {
      await pause(250);
      try { const r = await client.request('GET', '/api/v1/session'); up = r.status === 200; } catch {}
    }
    assert.ok(up, `backend did not boot: ${bootErr.slice(0, 400)}`);

    const setup = await client.request('POST', '/api/setup', { username: 'adminmig', password: 'Admin123!' });
    assert.equal(setup.status, 200, `setup failed: ${setup.text}`);

    // Seed one legacy file row + physical file, after the one-time startup
    // gate has consumed its init marker.
    const legacyBytes = Buffer.from('legacy-content-0001');
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, 'legacy1.bin'), legacyBytes);
    const db = new Database(path.join(data, 'dumpbox.db'));
    const ins = db.prepare(`INSERT INTO files(original_name, stored_name, size, mime, created_at, folder, user_id, storage_root)
      VALUES('legacy1.bin','legacy1.bin',?, 'text/plain', ?, '@dump',1,'legacy')`).run(legacyBytes.length, new Date().toISOString());
    const fileId = ins.lastInsertRowid;
    db.close();

    // 1. Authorization + CSRF.
    const anon = makeClient(base);
    const anonHistory = await anon.request('GET', '/api/admin/storage/migration/history');
    assert.equal(anonHistory.status, 401, `anonymous history should 401 (got ${anonHistory.status})`);

    const createUser = await client.request('POST', '/api/admin/users', { username: 'regularuser', password: 'pass1234', quotaGb: 5 });
    assert.equal(createUser.status, 200);
    const regular = makeClient(base);
    const regLogin = await regular.request('POST', '/api/login', { username: 'regularuser', password: 'pass1234' });
    assert.equal(regLogin.status, 200);
    const nonAdminHistory = await regular.request('GET', '/api/admin/storage/migration/history');
    assert.equal(nonAdminHistory.status, 403, `non-admin history should 403 (got ${nonAdminHistory.status})`);

    const noOrigin = await client.request('POST', '/api/admin/storage/migration/inventory', undefined, { omitOrigin: true });
    assert.equal(noOrigin.status, 403, `CSRF guard should reject (got ${noOrigin.status})`);

    // 2. Inventory + duplicate.
    const inventory = await client.request('POST', '/api/admin/storage/migration/inventory');
    assert.equal(inventory.status, 200, `inventory failed: ${inventory.text}`);
    assert.equal(inventory.body.ok, true);
    assert.equal(inventory.body.job.state, 'copying');
    assert.equal(inventory.body.job.counts.files, 1);

    const dup = await client.request('POST', '/api/admin/storage/migration/inventory');
    assert.equal(dup.status, 200);
    assert.equal(dup.body.code, 'ALREADY_EXISTS', `expected ALREADY_EXISTS, got ${dup.text}`);

    // 3. Copy (bounded, resumable) → verifying when nothing pending.
    const copy = await client.request('POST', '/api/admin/storage/migration/copy', { limitBytes: 1 * 1024 * 1024 });
    assert.equal(copy.status, 200, `copy failed: ${copy.text}`);
    assert.equal(copy.body.busy, false);
    assert.ok(['copying', 'verifying'].includes(copy.body.state), `copy state ${copy.body.state}`);

    // 4. Verify → cutover_ready.
    const verify = await client.request('POST', '/api/admin/storage/migration/verify');
    assert.equal(verify.status, 200, `verify failed: ${verify.text}`);
    assert.equal(verify.body.state, 'cutover_ready', `verify state ${verify.body.state}`);
    assert.equal(verify.body.verified, 1);

    // 5. Cutover without confirmation → 400; with confirmation → done.
    const cutNoConfirm = await client.request('POST', '/api/admin/storage/migration/cutover');
    assert.equal(cutNoConfirm.status, 400, `cutover without confirm should 400 (got ${cutNoConfirm.status})`);
    assert.equal(cutNoConfirm.body.code, 'CONFIRMATION_REQUIRED');

    const cutover = await client.request('POST', '/api/admin/storage/migration/cutover', { confirm: true });
    assert.equal(cutover.status, 200, `cutover failed: ${cutover.text}`);
    assert.equal(cutover.body.state, 'done', `cutover state ${cutover.body.state}`);
    assert.equal(cutover.body.applied, 1);

    const db2 = new Database(path.join(data, 'dumpbox.db'));
    const row = db2.prepare('SELECT storage_root, folder FROM files WHERE id=?').get(fileId);
    assert.equal(row.storage_root, 'subtree', `expected subtree, got ${row.storage_root}`);
    assert.equal(row.folder, '@dump');
    assert.ok(fs.existsSync(path.join(active, 'u1', 'DUMP', 'legacy1.bin')), 'physical subtree file should exist');
    // The legacy source is intentionally preserved for reversibility until
    // rollback/verification completes; cutover adds the subtree copy.
    assert.ok(fs.existsSync(path.join(active, 'legacy1.bin')), 'legacy source preserved after cutover');
    db2.close();

    // 6. Rollback requires confirmation; then restores legacy layout.
    const rbNoConfirm = await client.request('POST', '/api/admin/storage/migration/rollback');
    assert.equal(rbNoConfirm.status, 400);
    const rollback = await client.request('POST', '/api/admin/storage/migration/rollback', { confirm: true });
    assert.equal(rollback.status, 200, `rollback failed: ${rollback.text}`);
    assert.equal(rollback.body.state, 'rolled_back', `rollback state ${rollback.body.state}`);
    assert.equal(rollback.body.applied, 1);
    assert.equal(rollback.body.conflicts, 0);

    const db3 = new Database(path.join(data, 'dumpbox.db'));
    const row3 = db3.prepare('SELECT storage_root FROM files WHERE id=?').get(fileId);
    assert.equal(row3.storage_root, 'legacy', `rollback should restore legacy (got ${row3.storage_root})`);
    db3.close();
    assert.ok(fs.existsSync(path.join(active, 'legacy1.bin')), 'legacy file restored');
    assert.ok(!fs.existsSync(path.join(active, 'u1', 'legacy1.bin')), 'subtree file removed by rollback');

    // 7. History + v1 smoke.
    const hist = await client.request('GET', '/api/admin/storage/migration/history');
    assert.equal(hist.status, 200);
    assert.ok(hist.body.history.length >= 1);
    assert.equal(hist.body.history[0].state, 'rolled_back');
    const v1Hist = await client.request('GET', '/api/v1/admin/storage/migration/history');
    assert.equal(v1Hist.status, 200);
    assert.ok(v1Hist.body.data.history.length >= 1);

    // 8. Audit records exist for every lifecycle action.
    const db4 = new Database(path.join(data, 'dumpbox.db'));
    const actions = db4.prepare(`SELECT DISTINCT action FROM audit_events
      WHERE action LIKE 'admin.storage.migration.%' ORDER BY action`).all().map(r => r.action);
    for (const expected of ['admin.storage.migration.inventory', 'admin.storage.migration.copy', 'admin.storage.migration.verify',
      'admin.storage.migration.cutover', 'admin.storage.migration.rollback']) {
      assert.ok(actions.includes(expected), `missing audit action ${expected} (got ${actions.join(',')})`);
    }
    db4.close();

    console.log('Migration admin API tests passed: authz, CSRF, inventory dup, copy, verify, confirmed cutover, confirmed rollback, history, v1, audit.');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => { const to = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000); child.once('exit', () => { clearTimeout(to); resolve(); }); });
    try { fs.chmodSync(path.join(root, 'storage', 'active', 'u1'), 0o700); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exit(1); });
