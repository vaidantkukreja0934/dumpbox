#!/usr/bin/env node
// D13 companion — direct unit coverage of the pending-restore journal machine
// (applyPendingRestore): valid application, refusal of unsafe markers, and
// rollback recovery artifacts, without booting a server.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// The module talks to server-settings for data/storage defaults; we inject
// explicit options so no real config is touched.
const { applyPendingRestore } = require('../backend/core/pending-restore');
const serverSettings = require('../backend/core/server-settings');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-pending-restore-'));
const dataDir = path.join(root, 'data');
const storage = path.join(root, 'storage');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(storage, { recursive: true });

function fakeFs() {
  return {...fs};
}

function writeMarker(marker) {
  fs.writeFileSync(path.join(dataDir, 'pending-restore.json'), JSON.stringify(marker));
}

function validId() { return 'a'.repeat(20); }

(async () => {
  let faults = 0;
  const check = (name, fn) => {
    try { fn(); console.log(`PASS ${name}`); }
    catch (error) { faults++; console.error(`FAIL ${name}: ${error.message}`); }
  };

  // 1. No marker → none.
  check('no marker returns none', () => {
    const result = applyPendingRestore({ dataDir, storagePath: storage, saveSettings: () => {}, fileSystem: fakeFs(), logger: { log(){}, error(){} } });
    assert.equal(result.status, 'none');
  });

  // 2. Invalid marker paths are refused before any filesystem action.
  check('invalid marker refused', () => {
    fs.writeFileSync(path.join(dataDir, 'pending-restore.json'), JSON.stringify({
      id: validId(),
      stageRoot: path.join(root, 'elsewhere'),
      stagedDb: path.join(dataDir, '.restore-aaaaaaaaaaaaaaaaaaaa.db'),
      rollbackStorage: `${storage}.before-restore-aaaaaaaaaaaaaaaaaaaa`,
      rollbackDb: `${path.join(dataDir, 'dumpbox.db')}.before-restore-aaaaaaaaaaaaaaaaaaaa`,
      originalSettings: serverSettings.get()
    }));
    assert.throws(() => applyPendingRestore({ dataDir, storagePath: storage, saveSettings: () => {}, fileSystem: fakeFs(), logger: { log(){}, error(){} } }),
      /invalid paths/);
  });

  // 3. rollbackRequired marker → rollback when old copy exists (storage was
  // already moved aside during an interrupted promotion).
  check('rollbackRequired rolls back', () => {
    const id = validId();
    const stageRoot = path.join(root, `.dumpbox-restore-${id}-stage`);
    fs.mkdirSync(stageRoot, { recursive: true });
    fs.mkdirSync(path.join(stageRoot, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'storage', 'newfile'), 'new');
    const stagedDb = path.join(dataDir, `.restore-${id}.db`);
    fs.writeFileSync(stagedDb, 'stageddb');
    const rollbackStorage = `${storage}.before-restore-${id}`;
    const rollbackDb = `${path.join(dataDir, 'dumpbox.db')}.before-restore-${id}`;
    fs.rmSync(storage, { recursive: true, force: true }); // storage already promoted/removed
    fs.mkdirSync(rollbackStorage, { recursive: true });
    fs.writeFileSync(path.join(rollbackStorage, 'oldfile'), 'old');
    fs.writeFileSync(rollbackDb, 'olddb');
    writeMarker({ id, stageRoot, stagedDb, rollbackStorage, rollbackDb, rollbackRequired: true, originalSettings: serverSettings.get() });
    const result = applyPendingRestore({ dataDir, storagePath: storage, saveSettings: () => {}, fileSystem: fakeFs(), logger: { log(){}, error(){} } });
    assert.equal(result.status, 'rolled-back');
    assert.equal(fs.readFileSync(path.join(storage, 'oldfile'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(dataDir, 'dumpbox.db'), 'utf8'), 'olddb');
    assert.ok(!fs.existsSync(path.join(dataDir, 'pending-restore.json')));
  });

  // 4. Valid staged restore applies and clears the marker.
  check('valid staged restore applies', () => {
    const id = validId();
    const stageRoot = path.join(root, `.dumpbox-restore-${id}-stage`);
    fs.mkdirSync(stageRoot, { recursive: true });
    fs.mkdirSync(path.join(stageRoot, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'storage', 'newfile'), 'new');
    fs.mkdirSync(path.join(stageRoot, 'data'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'data', 'server-settings.json'), JSON.stringify(serverSettings.get()));
    const stagedDb = path.join(dataDir, `.restore-${id}.db`);
    fs.writeFileSync(stagedDb, 'stageddb');
    const rollbackStorage = `${storage}.before-restore-${id}`;
    const rollbackDb = `${path.join(dataDir, 'dumpbox.db')}.before-restore-${id}`;
    writeMarker({ id, stageRoot, stagedDb, rollbackStorage, rollbackDb, originalSettings: serverSettings.get() });
    const saved = [];
    const result = applyPendingRestore({ dataDir, storagePath: storage, saveSettings: value => saved.push(value), fileSystem: fakeFs(), logger: { log(){}, error(){} } });
    assert.equal(result.status, 'restored');
    assert.equal(fs.readFileSync(path.join(storage, 'newfile'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(dataDir, 'dumpbox.db'), 'utf8'), 'stageddb');
    assert.ok(!fs.existsSync(path.join(dataDir, 'pending-restore.json')));
    assert.equal(saved.length, 1);
  });

  // 5. Interrupted promotion (rollback artifacts present, storage absent) rolls
  // back deterministically.
  check('interrupted promotion rolls back', () => {
    const id = validId();
    const stageRoot = path.join(root, `.dumpbox-restore-${id}-stage`);
    fs.mkdirSync(stageRoot, { recursive: true });
    fs.mkdirSync(path.join(stageRoot, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'storage', 'newfile'), 'new');
    const stagedDb = path.join(dataDir, `.restore-${id}.db`);
    fs.writeFileSync(stagedDb, 'stageddb');
    const rollbackStorage = `${storage}.before-restore-${id}`;
    const rollbackDb = `${path.join(dataDir, 'dumpbox.db')}.before-restore-${id}`;
    fs.rmSync(storage, { recursive: true, force: true });
    fs.rmSync(path.join(dataDir, 'dumpbox.db'), { force: true }); // db already moved aside in interruption
    fs.mkdirSync(rollbackStorage, { recursive: true });
    fs.writeFileSync(path.join(rollbackStorage, 'oldfile'), 'old');
    fs.writeFileSync(rollbackDb, 'olddb');
    writeMarker({ id, stageRoot, stagedDb, rollbackStorage, rollbackDb, originalSettings: serverSettings.get() });
    const result = applyPendingRestore({ dataDir, storagePath: storage, saveSettings: () => {}, fileSystem: fakeFs(), logger: { log(){}, error(){} } });
    assert.equal(result.status, 'rolled-back');
    assert.equal(fs.readFileSync(path.join(storage, 'oldfile'), 'utf8'), 'old');
  });

  if (faults) { console.error(`${faults} pending-restore checks failed`); process.exit(1); }
  console.log('Pending-restore journal checks passed (5/5).');
  await fsp.rm(root, { recursive: true, force: true });
})().catch(err => { console.error(err); process.exit(1); });
