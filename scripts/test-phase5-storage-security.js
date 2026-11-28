#!/usr/bin/env node
/* Phase 5 behavioural checks for startup-managed-root and storage symlink safety. */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'phase5-storage-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
const OUTSIDE = path.join(TMP, 'outside');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });
process.env.DUMPBOX_DATA_DIR = DATA;
process.env.DUMPBOX_STORAGE_DIR = STORAGE;

const { createStorageEngine } = require('../backend/core/storage-engine');
const startup = require('../backend/core/startup-storage-check');

let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };

try {
  // Managed roots behind a fresh-install marker must be real directories.
  startup.createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
  fs.symlinkSync(OUTSIDE, path.join(STORAGE, 'active'));
  assert.throws(() => startup.checkStartupStorage(), error =>
    error.code === 'STORAGE_PATH_SYMLINK' || /symbolic link/i.test(error.message || ''));
  pass('fresh install rejects a symlinked managed root');

  // A symlink planted after the initial lstat walk must still be rejected
  // immediately before a filesystem mutation.
  fs.rmSync(path.join(STORAGE, 'active'), { force: true });
  fs.mkdirSync(path.join(STORAGE, 'active'), { recursive: true });
  fs.mkdirSync(path.join(STORAGE, 'trash'), { recursive: true });
  fs.mkdirSync(path.join(STORAGE, 'rooms'), { recursive: true });
  fs.mkdirSync(path.join(STORAGE, 'active', 'u1'), { recursive: true });
  fs.symlinkSync(OUTSIDE, path.join(STORAGE, 'active', 'u1', 'link'));
  const engine = createStorageEngine({
    activeRoot: path.join(STORAGE, 'active'),
    trashRoot: path.join(STORAGE, 'trash'),
    roomsRoot: path.join(STORAGE, 'rooms')
  });
  assert.throws(() => engine.resolve('u1/link/file.txt', { area: 'active', allowMissing: true }), error =>
    /symbolic link/i.test(String(error.message || error)));
  pass('storage resolve rejects a symlink planted in the missing-parent window');
} finally {
  fs.chmodSync(TMP, 0o700);
  for (const child of fs.readdirSync(TMP)) {
    const target = path.join(TMP, child);
    try { fs.chmodSync(target, 0o700); } catch {}
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`${passed} Phase 5 storage-security checks passed.`);
