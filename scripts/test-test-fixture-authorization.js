#!/usr/bin/env node
'use strict';

/* R1: explicit DUMPBOX_TEST_FIXTURE=1 is required for disposable auto-init. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'backend/server.js');
const TMP = path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(TMP, { recursive: true });
let passed = 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}
function waitForExit(child, timeoutMs = 3000) {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
async function startServer(data, storage, { fixture = false, timeoutMs = 12000 } = {}) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1',
    DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
    DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
    DUMPBOX_SYSTEMD_UNIT: 'dumpbox-fixture-auth-test.service', DUMPBOX_SYSTEMD_SCOPE: 'user' };
  delete env.DUMPBOX_TEST_FIXTURE;
  if (fixture) env.DUMPBOX_TEST_FIXTURE = '1';
  const child = spawn(process.execPath, [SERVER], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', c => { log += c.toString(); });
  child.stderr.on('data', c => { log += c.toString(); });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null && !log.includes('DUMPBOX running')) {
    await new Promise(r => setTimeout(r, 50));
  }
  const ok = log.includes('DUMPBOX running') && child.exitCode === null && child.signalCode === null;
  if (ok) { await new Promise(r => setTimeout(r, 150)); child.kill('SIGTERM'); await waitForExit(child); }
  else if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await waitForExit(child); }
  return { ok, log };
}
function pass(name) { passed++; console.log('PASS ' + name); }
function tmpPair(prefix) {
  const root = fs.mkdtempSync(path.join(TMP, prefix));
  return { root, data: path.join(root, 'data'), storage: path.join(root, 'storage') };
}

(async () => {
  // 1. Temporary empty paths without the flag must not auto-initialise.
  {
    const { data, storage } = tmpPair('fixture-noflag-');
    fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(storage, { recursive: true });
    const run = await startServer(data, storage);
    assert.equal(run.ok, false, 'fixture initialised without explicit flag');
    assert.match(run.log, /DATABASE_MISSING|database is missing/i);
    assert.ok(!fs.existsSync(path.join(data, 'dumpbox.db')), 'database was created without flag');
    pass('temporary empty paths without flag do not auto-initialise');
  }

  // 2. Temporary empty paths with the flag initialise when all conditions hold.
  {
    const { data, storage } = tmpPair('fixture-flag-');
    fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(storage, { recursive: true });
    const run = await startServer(data, storage, { fixture: true });
    assert.equal(run.ok, true, `flagged fixture failed: ${run.log}`);
    assert.ok(fs.existsSync(path.join(data, 'dumpbox.db')));
    assert.ok(!fs.existsSync(path.join(data, '.dumpbox-initialize')), 'marker not consumed');
    pass('temporary empty paths with flag initialise safely');
  }

  // 3. A non-temporary path cannot use fixture authorisation.
  {
    const root = fs.mkdtempSync(path.join(ROOT, '.phase2-nontmp-'));
    try {
      const data = path.join(root, 'data'), storage = path.join(root, 'storage');
      fs.mkdirSync(data); fs.mkdirSync(storage);
      const run = await startServer(data, storage, { fixture: true });
      assert.equal(run.ok, false, 'non-temporary path was auto-initialised');
      assert.ok(!fs.existsSync(path.join(data, 'dumpbox.db')));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    pass('non-temporary paths cannot use fixture authorisation');
  }

  // 4. Non-empty paths cannot use fixture authorisation and are preserved.
  {
    const { data, storage } = tmpPair('fixture-nonempty-');
    fs.mkdirSync(data); fs.mkdirSync(storage);
    fs.writeFileSync(path.join(data, 'keep.txt'), 'important');
    fs.writeFileSync(path.join(storage, 'keep.bin'), 'important');
    const run = await startServer(data, storage, { fixture: true });
    assert.equal(run.ok, false, 'non-empty paths were overwritten');
    assert.equal(fs.readFileSync(path.join(data, 'keep.txt'), 'utf8'), 'important');
    assert.equal(fs.readFileSync(path.join(storage, 'keep.bin'), 'utf8'), 'important');
    pass('non-empty paths reject fixture mode and preserve data');
  }

  // 5. An existing installation cannot be replaced through fixture mode.
  {
    const { data, storage } = tmpPair('fixture-existing-');
    fs.mkdirSync(data); fs.mkdirSync(storage);
    require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: data, storageDir: storage });
    let run = await startServer(data, storage, { fixture: true });
    assert.equal(run.ok, true, `seed fixture failed: ${run.log}`);
    const replaced = path.join(tmpPair('fixture-replacement-').root, 'empty-storage');
    fs.mkdirSync(replaced, { recursive: true });
    run = await startServer(data, replaced, { fixture: true });
    assert.equal(run.ok, false, 'existing DB was repointed at empty storage');
    assert.deepEqual(fs.readdirSync(replaced), [], 'replacement tree was created');
    pass('existing installations cannot be replaced via fixture mode');
  }

  // 6. Marker/lock protections still hold when a marker is present.
  {
    const { data, storage } = tmpPair('fixture-lock-');
    fs.mkdirSync(data); fs.mkdirSync(storage);
    require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: data, storageDir: storage });
    fs.writeFileSync(path.join(data, '.dumpbox-init.lock'), JSON.stringify({ version: 1, token: 'foreign-lock', pid: 0 }));
    const run = await startServer(data, storage);
    assert.equal(run.ok, false, 'foreign lock was ignored');
    assert.match(run.log, /INIT_LOCKED|Initialisation is locked/i);
    assert.ok(fs.existsSync(path.join(data, '.dumpbox-initialize')), 'marker was consumed while locked');
    pass('marker/lock protections remain intact');
  }

  console.log(`\n${passed} fixture-authorisation checks passed.`);
  process.exit(0);
})().catch(error => { console.error('FAIL ' + error.message); process.exit(1); });
