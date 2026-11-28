#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'backend/server.js');
const TMP_ROOT = path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(TMP_ROOT, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeEnv(dataDir, storageDir, port) {
  return {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DUMPBOX_DATA_DIR: dataDir,
    DUMPBOX_STORAGE_DIR: storageDir,
    DUMPBOX_SESSION_SECRET: 'startup-safety-test-secret-0123456789abcdef',
    DUMPBOX_SYSTEMD_UNIT: 'dumpbox-startup-safety-test.service',
    DUMPBOX_SYSTEMD_SCOPE: 'user',
    NODE_ENV: 'test'
  };
}

function waitForExit(child, timeoutMs) {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => resolve(), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function startServer(dataDir, storageDir, { timeoutMs = 15000 } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: makeEnv(dataDir, storageDir, port),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk.toString(); });
  child.stderr.on('data', chunk => { log += chunk.toString(); });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null && !log.includes('DUMPBOX running')) {
    await sleep(50);
  }
  const ready = log.includes('DUMPBOX running') && child.exitCode === null && child.signalCode === null;
  if (ready) {
    await sleep(150);
    child.kill('SIGTERM');
    await waitForExit(child, 3000);
    return { ok: true, log, port };
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await waitForExit(child, 3000);
  }
  return { ok: false, log, exitCode: child.exitCode, signalCode: child.signalCode };
}

async function main() {
  const results = [];
  const pass = name => { results.push(`PASS ${name}`); console.log(`PASS ${name}`); };

  // 1. Fresh installation initialises correctly.
  {
    const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'ud-startup-fresh-'));
    const data = path.join(tmp, 'data');
    const storage = path.join(tmp, 'storage');
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    fs.mkdirSync(storage, { recursive: true });
    require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: data, storageDir: storage });
    assert.ok(fs.existsSync(path.join(data, '.dumpbox-initialize')));
    const run = await startServer(data, storage);
    assert.equal(run.ok, true, `fresh startup failed:\n${run.log}`);
    assert.ok(fs.existsSync(path.join(data, 'dumpbox.db')), 'database not created');
    assert.ok(!fs.existsSync(path.join(data, '.dumpbox-initialize')), 'marker was not consumed');
    for (const name of ['active', 'trash', 'rooms']) {
      assert.ok(fs.statSync(path.join(storage, name)).isDirectory(), `storage subtree ${name} missing`);
    }
    pass('fresh installation initialises and consumes marker');
    global.__phase1Existing = { tmp, data, storage };
  }

  // 2. Existing installation starts with its expected database.
  {
    const { data, storage } = global.__phase1Existing;
    const run = await startServer(data, storage);
    assert.equal(run.ok, true, `existing startup failed:\n${run.log}`);
    assert.ok(!fs.existsSync(path.join(data, '.dumpbox-initialize')), 'marker reappeared on existing start');
    pass('existing installation starts without reinitialising');
  }

  // 3. Existing installation with a missing database fails safely.
  {
    const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'ud-startup-nodb-'));
    const data = path.join(tmp, 'data');
    const storage = path.join(tmp, 'storage');
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(storage, 'active'), { recursive: true });
    fs.mkdirSync(path.join(storage, 'trash'), { recursive: true });
    fs.mkdirSync(path.join(storage, 'rooms'), { recursive: true });
    fs.writeFileSync(path.join(data, 'server-settings.json'), '{}');
    const run = await startServer(data, storage, { expectSuccess: false });
    assert.equal(run.ok, false, 'startup unexpectedly succeeded without a database');
    assert.match(run.log, /database is missing/i);
    assert.ok(!fs.existsSync(path.join(data, 'dumpbox.db')), 'empty replacement database was created');
    assert.ok(fs.existsSync(path.join(data, 'server-settings.json')), 'existing data was altered');
    pass('missing database fails closed without a replacement');
  }

  // 4. Existing installation with a missing storage directory fails safely.
  {
    const { data, storage } = global.__phase1Existing;
    const moved = `${storage}.moved`;
    fs.renameSync(storage, moved);
    const run = await startServer(data, storage, { expectSuccess: false });
    assert.equal(run.ok, false, 'startup unexpectedly succeeded without storage');
    assert.match(run.log, /storage directory is missing/i);
    assert.ok(!fs.existsSync(storage), 'empty replacement storage was created');
    fs.renameSync(moved, storage);
    pass('missing storage fails closed without a replacement');
  }

  // 5. Externally configured directories are respected.
  {
    const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'ud-startup-external-'));
    const data = path.join(tmp, 'external-data');
    const storage = path.join(tmp, 'external-storage');
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    fs.mkdirSync(storage, { recursive: true });
    require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: data, storageDir: storage });
    const run = await startServer(data, storage);
    assert.equal(run.ok, true, `external startup failed:\n${run.log}`);
    assert.ok(fs.existsSync(path.join(data, 'dumpbox.db')), 'external database not created');
    assert.ok(!fs.existsSync(path.join(ROOT, 'data', '.dumpbox-initialize')), 'default data dir was touched');
    pass('externally configured data/storage directories are used');
  }

  // 6. An invalid configured path produces a clear error.
  {
    const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'ud-startup-invalid-'));
    const badData = path.join(tmp, 'not-a-directory');
    fs.writeFileSync(badData, 'x');
    const storage = path.join(tmp, 'storage');
    fs.mkdirSync(storage, { recursive: true });
    const run = await startServer(badData, storage, { expectSuccess: false, timeoutMs: 8000 });
    assert.equal(run.ok, false, 'startup unexpectedly succeeded with a file as data dir');
    assert.match(run.log, /data directory is missing|not a directory/i);
    pass('invalid data path fails with an actionable error');
  }

  // 7. Upgrade/startup does not silently create an empty replacement instance.
  {
    const { data, storage } = global.__phase1Existing;
    const tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'ud-startup-replace-'));
    const emptyStorage = path.join(tmp, 'empty-storage');
    fs.mkdirSync(emptyStorage, { recursive: true });
    const run = await startServer(data, emptyStorage, { expectSuccess: false });
    assert.equal(run.ok, false, 'startup silently switched storage directories');
    assert.match(run.log, /storage subtree is missing/i);
    assert.deepEqual(fs.readdirSync(emptyStorage), [], 'empty replacement tree was created');
    pass('no silent empty replacement on storage path change');
  }

  // 8. Documentation no longer recommends destructive removal of persistent data.
  {
    const doc = fs.readFileSync(path.join(ROOT, 'docs/INSTALLATION.md'), 'utf8');
    assert.doesNotMatch(doc, /^\s*rm -rf\s/m, 'destructive command is still an instruction');
    assert.match(doc, /Do \*\*not\*\* run\s*\n\s*`rm -rf "\$HOME\/dumpbox"`/, 'warning about destructive command missing');
    assert.match(doc, /both live under the install\s+directory/i);
    assert.match(doc, /## Safe uninstall/);
    pass('installation docs describe actual data location and safe reinstall');
  }

  // 9. Safe uninstall instructions preserve default and external data.
  {
    const doc = fs.readFileSync(path.join(ROOT, 'docs/INSTALLATION.md'), 'utf8');
    assert.match(doc, /systemctl --user disable/);
    assert.match(doc, /Keep \$HOME\/dumpbox\/data and \$HOME\/dumpbox\/storage/);
    assert.match(doc, /DUMPBOX_DATA_DIR \/ DUMPBOX_STORAGE_DIR paths/);
    pass('uninstall instructions preserve default and external data directories');
  }

  console.log(`\n${results.length} startup-storage-safety checks passed.`);
  process.exit(0);
}

main().catch(error => {
  console.error(`FAIL ${error.message}`);
  process.exit(1);
});
