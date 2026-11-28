'use strict';

const fs = require('node:fs');
const path = require('node:path');
const serverSettings = require('./server-settings');
const { durableRename, durableUnlink, syncDirectory } = require('./durable-fs');

function applyPendingRestore({
  dataDir = serverSettings.DATA,
  storagePath = serverSettings.getStoragePath(),
  saveSettings = value => serverSettings.save(value),
  fileSystem = fs,
  logger = console
} = {}) {
  const markerPath = path.join(dataDir, 'pending-restore.json');
  if (!fileSystem.existsSync(markerPath)) return { status: 'none' };
  const marker = JSON.parse(fileSystem.readFileSync(markerPath, 'utf8'));
  const storage = path.resolve(storagePath);
  const dbFile = path.join(dataDir, 'dumpbox.db');
  const stageRoot = path.resolve(String(marker.stageRoot || ''));
  const stagedStorage = path.join(stageRoot, 'storage');
  const stagedDb = path.resolve(String(marker.stagedDb || ''));
  const rollbackStorage = path.resolve(String(marker.rollbackStorage || ''));
  const rollbackDb = path.resolve(String(marker.rollbackDb || ''));
  const rollbackWal = `${rollbackDb}-wal`;
  const rollbackShm = `${rollbackDb}-shm`;
  const id = String(marker.id || '');
  const rollbackMarkerTemp = `${markerPath}.${id}.rollback.tmp`;
  const removeTree = directory => {
    fileSystem.rmSync(directory, { recursive: true, force: true });
    syncDirectory(path.dirname(directory), fileSystem);
  };

  let originalSettings;
  try { originalSettings = serverSettings.validateSettings(marker.originalSettings); }
  catch { throw new Error('Pending DumpBox restore has invalid saved settings; refusing to apply it.'); }
  if (!/^[a-f0-9]{20}$/.test(id) || path.dirname(stageRoot) !== path.dirname(storage) ||
      !path.basename(stageRoot).startsWith(`.dumpbox-restore-${id}-`) ||
      stagedDb !== path.join(dataDir, `.restore-${id}.db`) ||
      rollbackStorage !== `${storage}.before-restore-${id}` ||
      rollbackDb !== `${dbFile}.before-restore-${id}`) {
    throw new Error('Pending DumpBox restore has invalid paths; refusing to apply it.');
  }

  const stagedSecret = path.join(stageRoot, 'data', '.session-secret');
  if (fileSystem.existsSync(stagedSecret)) {
    fileSystem.rmSync(stagedSecret, { recursive: true, force: true });
    syncDirectory(path.dirname(stagedSecret), fileSystem);
    logger.log('[DumpBox restore] Ignored a legacy session secret from the backup; the current signing secret is preserved.');
  }

  function rollback() {
    const storageBackupExists = fileSystem.existsSync(rollbackStorage);
    const dbBackupExists = fileSystem.existsSync(rollbackDb);
    const walBackupExists = fileSystem.existsSync(rollbackWal);
    const shmBackupExists = fileSystem.existsSync(rollbackShm);

    // Refuse ambiguous collisions before moving anything. In an interrupted
    // restore, a live new tree/database can coexist with its old rollback copy,
    // but its staged path must be empty because it was already promoted.
    if (storageBackupExists && fileSystem.existsSync(storage) && fileSystem.existsSync(stagedStorage)) {
      throw new Error('Restore storage rollback has conflicting paths; preserving the journal for recovery.');
    }
    if (dbBackupExists && fileSystem.existsSync(dbFile) && fileSystem.existsSync(stagedDb)) {
      throw new Error('Restore database rollback has conflicting paths; preserving the journal for recovery.');
    }
    if (walBackupExists && fileSystem.existsSync(`${dbFile}-wal`)) throw new Error('Restore WAL rollback has conflicting paths; preserving the journal for recovery.');
    if (shmBackupExists && fileSystem.existsSync(`${dbFile}-shm`)) throw new Error('Restore SHM rollback has conflicting paths; preserving the journal for recovery.');

    if (storageBackupExists) {
      if (fileSystem.existsSync(storage)) durableRename(storage, stagedStorage, fileSystem);
      durableRename(rollbackStorage, storage, fileSystem);
    }
    if (dbBackupExists) {
      if (fileSystem.existsSync(dbFile)) durableRename(dbFile, stagedDb, fileSystem);
      durableRename(rollbackDb, dbFile, fileSystem);
    }
    if (walBackupExists) durableRename(rollbackWal, `${dbFile}-wal`, fileSystem);
    if (shmBackupExists) durableRename(rollbackShm, `${dbFile}-shm`, fileSystem);

    saveSettings(originalSettings);
    durableUnlink(markerPath, fileSystem);
    try { fileSystem.rmSync(rollbackMarkerTemp, { force: true }); } catch {}
    removeTree(stageRoot);
    logger.error('[DumpBox restore] Restore did not complete; the previous data was put back.');
  }

  // A rollback artifact means a previous process began swapping files. Choose
  // rollback on restart: it is the only safe deterministic outcome before the
  // journal is removed.
  if (marker.rollbackRequired || [rollbackStorage, rollbackDb, rollbackWal, rollbackShm].some(fileSystem.existsSync)) {
    rollback();
    return { status: 'rolled-back', id };
  }

  try {
    if (!fileSystem.statSync(stagedStorage).isDirectory() || !fileSystem.statSync(stagedDb).isFile()) throw new Error('Staged restore files are missing.');
    durableRename(storage, rollbackStorage, fileSystem);
    durableRename(stagedStorage, storage, fileSystem);
    if (fileSystem.existsSync(`${dbFile}-wal`)) durableRename(`${dbFile}-wal`, rollbackWal, fileSystem);
    if (fileSystem.existsSync(`${dbFile}-shm`)) durableRename(`${dbFile}-shm`, rollbackShm, fileSystem);
    durableRename(dbFile, rollbackDb, fileSystem);
    durableRename(stagedDb, dbFile, fileSystem);

    // A ZIP backup cannot carry empty directories. Recreate the managed roots
    // so the Phase 1 startup storage gate accepts the restored tree.
    for (const area of ['active', 'trash', 'rooms']) {
      fileSystem.mkdirSync(path.join(storage, area), { recursive: true, mode: 0o700 });
    }
    const restoredSettings = JSON.parse(fileSystem.readFileSync(path.join(stageRoot, 'data', 'server-settings.json'), 'utf8'));
    if (!restoredSettings || typeof restoredSettings !== 'object' || Array.isArray(restoredSettings)) throw new Error('Backup server settings are invalid.');
    saveSettings({ ...serverSettings.validateSettings(restoredSettings), storagePath: storage });
    durableUnlink(markerPath, fileSystem);
    removeTree(stageRoot);
    logger.log(`[DumpBox restore] Restored backup ${id}; previous files are retained at the rollback location.`);
    return { status: 'restored', id };
  } catch (error) {
    try {
      const rollbackMarker = { ...marker, rollbackRequired: true };
      let fd;
      try {
        fd = fileSystem.openSync(rollbackMarkerTemp, 'wx', 0o600);
        fileSystem.writeFileSync(fd, `${JSON.stringify(rollbackMarker, null, 2)}\n`, 'utf8');
        fileSystem.fsyncSync(fd);
      } finally { if (fd !== undefined) fileSystem.closeSync(fd); }
      durableRename(rollbackMarkerTemp, markerPath, fileSystem);
      rollback();
    }
    catch (rollbackError) {
      logger.error('[DumpBox restore] Restore and rollback failed; the journal and rollback artifacts were preserved.');
      throw rollbackError;
    }
    return { status: 'rolled-back', id, error: error.message };
  }
}

module.exports = { applyPendingRestore };
