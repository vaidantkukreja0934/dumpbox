'use strict';

/**
 * Startup storage safety gate.
 *
 * A DumpBox instance may create its database and storage tree exactly once,
 * and only when an explicit one-time marker is present. After that, a missing
 * database or storage tree is a hard startup error. This closes the gap where
 * deleting (or mis-pointing) persistent storage silently produced an empty
 * instance that looked like a real installation.
 *
 * The marker lives in the configured data directory so it travels with the
 * persistent state it authorises. It is consumed only after the database has
 * been opened and migrations have committed.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const serverSettings = require('./server-settings');

const MARKER_NAME = '.dumpbox-initialize';
const LOCK_NAME = '.dumpbox-init.lock';
const MARKER_VERSION = 1;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function fsyncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    // Some filesystems do not permit fsync on directories; real I/O errors
    // must not be swallowed because marker/lock durability depends on them.
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function markerPath(dataDir) {
  return path.join(dataDir, MARKER_NAME);
}

function lockPath(dataDir) {
  return path.join(dataDir, LOCK_NAME);
}

function assertNoSymlink(target, label) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    fail('STORAGE_PATH_UNREADABLE', `${label} cannot be inspected: ${target} (${error.code || error.message})`);
  }
  if (stat.isSymbolicLink()) {
    fail('STORAGE_PATH_SYMLINK', `${label} must be a real directory, not a symlink: ${target}`);
  }
}

function assertWritableTarget(target, label) {
  const resolved = path.resolve(target);
  // An existing directory (e.g. a bind-mounted /data) is validated directly:
  // requiring its parent to be writable would needlessly require the container
  // root filesystem to be writable. A missing directory still needs a writable
  // parent so it can be created during initialisation.
  let subject = resolved;
  let stat;
  try {
    stat = fs.statSync(subject);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      fail('STORAGE_PATH_UNREADABLE', `${label} cannot be inspected: ${subject} (${error.code || error.message})`);
    }
    subject = path.dirname(resolved);
    try {
      stat = fs.statSync(subject);
    } catch {
      fail('STORAGE_PARENT_MISSING', `${label} parent directory does not exist: ${subject}`);
    }
  }
  if (!stat.isDirectory()) fail('STORAGE_PATH_INVALID', `${label} is not a directory: ${subject}`);
  try {
    fs.accessSync(subject, fs.constants.W_OK);
  } catch {
    fail('STORAGE_PARENT_READONLY', `${label} is not writable (check host-side ownership/permissions): ${subject}`);
  }
}

function assertSeparate(dataDir, storageDir) {
  const data = path.resolve(dataDir);
  const storage = path.resolve(storageDir);
  const dataToStorage = path.relative(data, storage);
  const storageToData = path.relative(storage, data);
  const inside = value => value === '' || (!value.startsWith('..') && !path.isAbsolute(value));
  if (inside(dataToStorage) || inside(storageToData)) {
    fail('STORAGE_PATHS_OVERLAP', `DUMPBOX_DATA_DIR and DUMPBOX_STORAGE_DIR must be separate directories: ${data} / ${storage}`);
  }
}

function readJson(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail('STORAGE_MARKER_UNREADABLE', `${label} cannot be read: ${file} (${error.code || error.message})`);
  }
  if (raw.length > 4096) fail('STORAGE_MARKER_INVALID', `${label} is too large: ${file}`);
  try {
    return JSON.parse(raw);
  } catch {
    fail('STORAGE_MARKER_INVALID', `${label} is not valid JSON: ${file}`);
  }
}

function validateMarker(markerFile, dataDir, storageDir) {
  let stat;
  try {
    stat = fs.lstatSync(markerFile);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('STORAGE_MARKER_UNREADABLE', `Initialisation marker cannot be inspected: ${markerFile}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail('STORAGE_MARKER_INVALID', `Initialisation marker must be a regular file: ${markerFile}`);
  }
  const marker = readJson(markerFile, 'Initialisation marker');
  if (marker.version !== MARKER_VERSION || !/^[a-f0-9]{32}$/.test(String(marker.token || '')) ||
      marker.dataDir !== path.resolve(dataDir) || marker.storageDir !== path.resolve(storageDir)) {
    fail('STORAGE_MARKER_INVALID',
      `Initialisation marker does not match this deployment; remove it only after verifying the database: ${markerFile}`);
  }
  return marker;
}

function listEntries(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    fail('STORAGE_PATH_UNREADABLE', `Cannot list directory: ${dir} (${error.code || error.message})`);
  }
}

function validateFreshTargets(dataDir, storageDir, allowManagedTree = false) {
  assertSeparate(dataDir, storageDir);
  assertWritableTarget(dataDir, 'Data directory');
  assertWritableTarget(storageDir, 'Storage directory');
  assertNoSymlink(dataDir, 'Data directory');
  assertNoSymlink(storageDir, 'Storage directory');

  if (fs.existsSync(dataDir)) {
    const allowed = new Set([MARKER_NAME, LOCK_NAME]);
    const extras = listEntries(dataDir).filter(name => !allowed.has(name));
    if (extras.length) {
      fail('STORAGE_NOT_FRESH',
        `Refusing to initialise: data directory already contains files (${extras.slice(0, 5).join(', ')}): ${dataDir}`);
    }
  }
  if (fs.existsSync(storageDir)) {
    let extras = listEntries(storageDir);
    if (allowManagedTree) {
      for (const name of ['active', 'trash', 'rooms']) {
        const managed = path.join(storageDir, name);
        assertNoSymlink(managed, `Storage ${name} directory`);
        if (fs.existsSync(managed) && !fs.statSync(managed).isDirectory()) {
          fail('STORAGE_NOT_FRESH', `Storage ${name} is not a directory: ${managed}`);
        }
      }
      extras = extras.filter(name => !['active', 'trash', 'rooms'].includes(name));
    }
    if (extras.length) {
      fail('STORAGE_NOT_FRESH',
        `Refusing to initialise: storage directory is not empty (${extras.slice(0, 5).join(', ')}): ${storageDir}`);
    }
  }
}

function validateExistingTargets(dataDir, storageDir) {
  assertSeparate(dataDir, storageDir);
  assertNoSymlink(dataDir, 'Data directory');
  assertNoSymlink(storageDir, 'Storage directory');

  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    fail('DATA_DIR_MISSING',
      `DumpBox data directory is missing: ${dataDir}. Restore it from backup or explicitly initialise a new instance.`);
  }
  const dbFile = path.join(dataDir, 'dumpbox.db');
  let dbStat;
  try {
    dbStat = fs.lstatSync(dbFile);
  } catch {
    fail('DATABASE_MISSING',
      `DumpBox database is missing: ${dbFile}. Restore it from backup; startup will not create an empty replacement.`);
  }
  if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.size === 0) {
    fail('DATABASE_INVALID', `DumpBox database is not a valid SQLite file: ${dbFile}`);
  }

  if (!fs.existsSync(storageDir) || !fs.statSync(storageDir).isDirectory()) {
    fail('STORAGE_DIR_MISSING',
      `DumpBox storage directory is missing: ${storageDir}. Restore it from backup; startup will not create an empty replacement.`);
  }
  for (const name of ['active', 'trash', 'rooms']) {
    const target = path.join(storageDir, name);
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      fail('STORAGE_TREE_MISSING', `Storage subtree is missing: ${target}. Restore it from backup.`);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      fail('STORAGE_TREE_INVALID', `Storage subtree is not a real directory: ${target}`);
    }
  }
}

function acquireLock(dataDir, storageDir) {
  const file = lockPath(dataDir);
  const token = crypto.randomBytes(16).toString('hex');
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') {
      fail('INIT_LOCKED',
        `Initialisation is locked by ${file}. Only remove this lock after verifying the database and storage state.`);
    }
    fail('INIT_LOCK_FAILED', `Cannot create initialisation lock: ${file} (${error.code || error.message})`);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ version: MARKER_VERSION, token, pid: process.pid, createdAt: new Date().toISOString(), dataDir: path.resolve(dataDir), storageDir: path.resolve(storageDir) }, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { file, token };
}

function releaseLock(lock) {
  if (!lock || !fs.existsSync(lock.file)) return;
  let contents;
  try {
    contents = readJson(lock.file, 'Initialisation lock');
  } catch {
    return;
  }
  if (contents.token === lock.token) fs.unlinkSync(lock.file);
}

function emptyOrMissing(dir) {
  if (!fs.existsSync(dir)) return true;
  if (!fs.statSync(dir).isDirectory()) return false;
  return fs.readdirSync(dir).length === 0;
}

function isTestFixture(dataDir, storageDir) {
  // R1: temporary-directory containment alone is not authorisation. A real
  // installation could live under the OS temp directory; only an explicit,
  // per-run opt-in may authorise fixture initialisation.
  if (process.env.DUMPBOX_TEST_FIXTURE !== '1') return false;
  const tmp = path.resolve(os.tmpdir());
  const insideTmp = target => {
    const relative = path.relative(tmp, path.resolve(target));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  if (!insideTmp(dataDir) || !insideTmp(storageDir)) return false;
  const projectRoot = path.resolve(__dirname, '../..');
  const defaultPaths = new Set([
    path.join(projectRoot, 'data'), path.join(projectRoot, 'storage'), '/data', '/storage'
  ]);
  if (defaultPaths.has(path.resolve(dataDir)) || defaultPaths.has(path.resolve(storageDir))) return false;
  return true;
}

function checkStartupStorage() {
  const dataDir = serverSettings.DATA;
  const storageDir = serverSettings.getStoragePath();
  const markerFile = markerPath(dataDir);
  let marker = validateMarker(markerFile, dataDir, storageDir);
  const fixture = isTestFixture(dataDir, storageDir);
  const dbFile = path.join(dataDir, 'dumpbox.db');
  const dbReady = fs.existsSync(dbFile) && fs.statSync(dbFile).size > 0;
  if (marker && fixture && dbReady) {
    // Another process already initialised this disposable fixture (e.g. the
    // app and the Universal Drop receiver share the same data directory).
    // Leave the lock alone: another fixture process may still hold it. A
    // concurrent initialiser will fail closed on INIT_MARKER_CHANGED instead
    // of having its live lock removed underneath it.
    try { fs.unlinkSync(markerFile); } catch { /* already consumed */ }
    marker = null;
  }
  if (!marker && fixture && emptyOrMissing(dataDir) && emptyOrMissing(storageDir)) {
    // Explicit test-fixture convenience: disposable temp dirs get the same
    // one-time marker an installer would create. Production paths never match.
    console.warn('[DumpBox test fixture] authorising one-time init of empty temporary data/storage directories');
    createFreshInstallMarker({ dataDir, storageDir });
    marker = validateMarker(markerFile, dataDir, storageDir);
  }
  if (!marker) {
    validateExistingTargets(dataDir, storageDir);
    return { mode: 'existing', dataDir, storageDir };
  }
  validateFreshTargets(dataDir, storageDir, true);
  const lock = acquireLock(dataDir, storageDir);
  return { mode: 'fresh', dataDir, storageDir, markerFile, markerToken: marker.token, lock };
}

function completeStartupStorageCheck(state) {
  if (!state || state.mode !== 'fresh') return;
  const lockContents = readJson(state.lock.file, 'Initialisation lock');
  if (lockContents.token !== state.lock.token) {
    fail('INIT_LOCK_MISMATCH', `Initialisation lock changed during startup: ${state.lock.file}`);
  }
  const marker = validateMarker(state.markerFile, state.dataDir, state.storageDir);
  if (!marker || marker.token !== state.markerToken) {
    fail('INIT_MARKER_CHANGED', `Initialisation marker changed during startup: ${state.markerFile}`);
  }
  // Consume the marker first: after this point an interrupted cleanup can
  // no longer leave a marker paired with an already-initialised database.
  fs.unlinkSync(state.markerFile);
  fsyncDirectory(state.dataDir);
  fs.unlinkSync(state.lock.file);
  fsyncDirectory(state.dataDir);
}

function createFreshInstallMarker({ dataDir, storageDir } = {}) {
  dataDir = dataDir ? path.resolve(dataDir) : serverSettings.DATA;
  storageDir = storageDir ? path.resolve(storageDir) : serverSettings.getStoragePath();
  const markerFile = markerPath(dataDir);
  if (fs.existsSync(markerFile)) {
    fail('MARKER_EXISTS', `A fresh-install marker already exists: ${markerFile}`);
  }
  validateFreshTargets(dataDir, storageDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lock = acquireLock(dataDir, storageDir);
  try {
    validateFreshTargets(dataDir, storageDir);
    if (fs.existsSync(markerFile)) fail('MARKER_EXISTS', `A fresh-install marker appeared during creation: ${markerFile}`);
    const token = crypto.randomBytes(16).toString('hex');
    let fd;
    try {
      fd = fs.openSync(markerFile, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') fail('MARKER_EXISTS', `A fresh-install marker appeared during creation: ${markerFile}`);
      fail('MARKER_CREATE_FAILED', `Cannot create fresh-install marker: ${markerFile} (${error.code || error.message})`);
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({
        version: MARKER_VERSION,
        token,
        dataDir,
        storageDir,
        createdAt: new Date().toISOString()
      }, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDirectory(dataDir);
    return { markerFile, dataDir, storageDir };
  } finally {
    releaseLock(lock);
    fsyncDirectory(dataDir);
  }
}

module.exports = {
  MARKER_NAME,
  LOCK_NAME,
  checkStartupStorage,
  completeStartupStorageCheck,
  createFreshInstallMarker
};
