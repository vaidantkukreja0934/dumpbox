'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const archiver = require('archiver');
const multer = require('multer');
const serverSettings = require('./server-settings');
const maintenance = require('./server-maintenance');
const { extractBackup, createBackupIntegrity, createVerifiedBackupStream } = require('./backup-archive');
const { syncTree, syncFile, syncDirectory } = require('./durable-fs');
const { inspectStorageTree, copyStorageTree } = require('./storage-move');
const { createStorageMoveJournal, recoverAfterRestart } = require('./storage-move-journal');
const { writeAuditedRestoreMarker } = require('./restore-request');

/** Backups must not carry stray secret-like settings keys; DB credentials stay in the dump. */
function scrubBackupSettings(settings) {
  const safe = { ...settings };
  const secretKey = /(secret|token|password|credential|apikey|api_key|privatekey|private_key)/i;
  for (const key of Object.keys(safe)) if (secretKey.test(key)) delete safe[key];
  return safe;
}

module.exports = function adminSettingsDomain({ app, admin, db, audit = null, ACTIVE, STORAGE, runningUploadMaxGb = 20 }) {
  const featureSettingsJournal = require('./settings-audit-journal').createSettingsAuditJournal({
    db, dataDir: serverSettings.DATA, settings: serverSettings
  });
  const featureSettingsUpdater = require('./feature-settings-update').createFeatureSettingsUpdater({
    db, audit, settings: serverSettings, journal: featureSettingsJournal
  });
  const storageMoveJournal = createStorageMoveJournal(serverSettings.DATA);
  let storageMove = null;
  let storageMoveJournalError = null;
  try { storageMove = storageMoveJournal.read(); }
  catch (error) {
    storageMoveJournalError = 'STORAGE_MOVE_JOURNAL_INVALID';
    console.error('[DumpBox storage move] Recovery journal is unavailable:', error.message);
  }
  const persistStorageMove = () => {
    if (storageMoveJournalError) throw new Error('Storage move journal is unavailable');
    storageMove.updatedAt = new Date().toISOString();
    return storageMoveJournal.write(storageMove);
  };
  if (storageMove && (['preparing', 'copying', 'publishing'].includes(storageMove.state) ||
      (storageMove.state === 'interrupted' && storageMove.publicationPending === true))) {
    storageMove = recoverAfterRestart(storageMove, serverSettings);
    try { persistStorageMove(); }
    catch (error) {
      storageMoveJournalError = 'STORAGE_MOVE_JOURNAL_UNAVAILABLE';
      console.error('[DumpBox storage move] Could not persist recovered state:', error.message);
    }
  }
  const recordAudit = (req,event) => {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { audit.record(req,event); }
    catch (cause) { throw Object.assign(new Error('Security audit service is unavailable', { cause }), { status: 503, code: 'AUDIT_UNAVAILABLE' }); }
  };
  const recordAuditFailure = (req,event) => {
    try { recordAudit(req,event); }
    catch (error) { console.error('[DumpBox admin audit] Could not record failure event:',error.message); }
  };
  // Keep restore uploads on the same filesystem as the target storage and
  // reserve space before accepting a large archive, rather than filling /tmp.
  function restoreUploadMiddleware(req, res, next) {
    let freeBytes;
    try { const stat = fs.statfsSync(path.dirname(STORAGE)); freeBytes = stat.bavail * stat.bsize; }
    catch { return res.status(503).json({ error: 'Could not check free space before accepting a backup.' }); }
    const reserveBytes = 512 * 1024 * 1024;
    const maxUploadBytes = Math.min(100 * 1024 * 1024 * 1024, freeBytes - reserveBytes);
    if (maxUploadBytes < 1024 * 1024) return res.status(507).json({ error: 'Not enough free space to stage a backup safely. Free up space and try again.' });
    const upload = multer({
      dest: path.dirname(STORAGE),
      limits: { fileSize: maxUploadBytes, files: 1 },
      fileFilter: (_req, file, callback) => callback(null, /\.zip$/i.test(file.originalname || ''))
    }).single('backup');
    upload(req, res, error => {
      if (error) {
        if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'This backup is larger than the safe staging limit for the available disk space.' });
        return res.status(400).json({ error: error.message || 'Could not receive the backup file.' });
      }
      next();
    });
  }

  function decodeMount(value) {
    return value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));
  }

  function volumes() {
    const output = new Map();
    try {
      for (const line of fs.readFileSync('/proc/self/mounts', 'utf8').split('\n')) {
        const columns = line.trim().split(/\s+/);
        if (columns.length < 3) continue;
        const mount = path.resolve(decodeMount(columns[1]));
        const type = columns[2];
        if (!['ext2','ext3','ext4','btrfs','xfs','f2fs','ntfs','ntfs3','exfat','fuseblk','overlay','zfs'].includes(type)) continue;
        if (mount.startsWith('/proc/') || mount.startsWith('/sys/') || mount.startsWith('/dev/') || mount.startsWith('/run/')) continue;
        if (output.has(mount)) continue;
        try {
          const stat = fs.statfsSync(mount);
          output.set(mount, { path: mount, type, totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize });
        } catch {}
      }
    } catch {}
    if (!output.size) {
      try {
        const root = path.parse(ACTIVE).root;
        const stat = fs.statfsSync(ACTIVE);
        output.set(root, { path: root, type: 'system', totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize });
      } catch {}
    }
    return [...output.values()].sort((a,b) => a.path.localeCompare(b.path));
  }

  async function runStorageMove(mountPath, jobId, req) {
    const source = path.resolve(STORAGE);
    const mount = path.resolve(mountPath);
    let destination = path.join(mount, 'DumpBox');
    let stagingPath = null;
    let stagingInfo = null;
    let reservationInfo = null;
    storageMove = { id: jobId, state: 'preparing', progress: 0, copiedBytes: 0, totalBytes: 0, source, destination, error: null, auditError: null, restartRequired: false };
    persistStorageMove();
    let completed = false;
    try {
      await maintenance.begin();
      const mountInfo = await fsp.stat(mount);
      if (!mountInfo.isDirectory()) throw Object.assign(new Error('Choose a mounted folder.'), { status: 400 });
      const resolvedMount = await fsp.realpath(mount);
      destination = path.join(resolvedMount, 'DumpBox');
      const resolvedDestination = path.resolve(resolvedMount, 'DumpBox');
      const inside = (child, parent) => {
        const relative = path.relative(parent, child);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      };
      if (inside(resolvedDestination, source) || inside(source, resolvedDestination)) {
        throw Object.assign(new Error('Choose a drive separate from the current storage folder.'), { status: 400 });
      }
      if (path.resolve(source) === resolvedDestination) throw Object.assign(new Error('DumpBox is already using this folder.'), { status: 400 });
      if (!fs.existsSync(source) || !(await fsp.stat(source)).isDirectory()) throw Object.assign(new Error('Current storage folder is unavailable.'), { status: 503 });

      const totalBytes = await inspectStorageTree(source);
      storageMove.totalBytes = totalBytes;
      persistStorageMove();
      let volume;
      try { volume = fs.statfsSync(resolvedMount); } catch { throw Object.assign(new Error('Could not check free space on that drive.'), { status: 400 }); }
      const freeBytes = volume.bavail * volume.bsize;
      const required = totalBytes + Math.max(512 * 1024 * 1024, Math.ceil(totalBytes * 0.05));
      if (freeBytes < required) throw Object.assign(new Error('That drive does not have enough free space for a safe copy.'), { status: 400 });

      if (fs.existsSync(destination)) {
        const info = await fsp.lstat(destination);
        if (!info.isDirectory() || info.isSymbolicLink()) throw Object.assign(new Error('A safe DumpBox folder cannot be created on that drive.'), { status: 409 });
        throw Object.assign(new Error('A folder named DumpBox already exists on that drive. Choose another drive.'), { status: 409 });
      }
      stagingPath = path.join(resolvedMount, `.DumpBox.dumpbox-move-${jobId}`);
      storageMove.destination = destination;
      storageMove.stagingPath = stagingPath;
      storageMove.state = 'copying';
      persistStorageMove();
      if (fs.existsSync(stagingPath)) throw Object.assign(new Error('A storage-move staging folder already exists. Choose another drive.'), { status: 409 });
      await copyStorageTree(source, stagingPath, storageMove, totalBytes, {
        onDestinationCreated: info => {
          stagingInfo = info;
          storageMove.stagingDev = info.dev;
          storageMove.stagingIno = info.ino;
          persistStorageMove();
        },
        onProgress: () => persistStorageMove()
      });
      await syncTree(stagingPath);
      storageMove.state = 'publishing';
      persistStorageMove();
      // Reserve the final path exclusively. The staged tree is published by
      // replacing only this empty directory; any pre-existing path wins.
      await fsp.mkdir(destination, { mode: 0o700 });
      reservationInfo = await fsp.lstat(destination);
      storageMove.reservationDev = reservationInfo.dev;
      storageMove.reservationIno = reservationInfo.ino;
      persistStorageMove();
      await fsp.rename(stagingPath, destination);
      syncDirectory(resolvedMount);
      stagingInfo = null;
      storageMove.progress = 100;
      serverSettings.save({ storagePath: destination });
      storageMove.state = 'ready-to-restart';
      storageMove.restartRequired = true;
      storageMove.error = null;
      storageMove.publicationPending = false;
      persistStorageMove();
      completed = true;
    } catch (error) {
      if (reservationInfo) {
        try {
          const current = await fsp.lstat(destination);
          if (current.dev === reservationInfo.dev && current.ino === reservationInfo.ino && current.isDirectory() &&
              (await fsp.readdir(destination)).length === 0) await fsp.rmdir(destination);
        } catch {}
      }
      let finalWasPublished = false;
      if (['publishing', 'ready-to-restart'].includes(storageMove.state) && Number.isSafeInteger(storageMove.stagingDev) && Number.isSafeInteger(storageMove.stagingIno)) {
        try {
          const current = await fsp.lstat(destination);
          finalWasPublished = current.isDirectory() && !current.isSymbolicLink() &&
            current.dev === storageMove.stagingDev && current.ino === storageMove.stagingIno;
        } catch {}
      }
      let settingsCommitted = false;
      if (finalWasPublished) {
        try { settingsCommitted = serverSettings.getStoragePath() === path.resolve(destination); } catch {}
      }
      storageMove.state = settingsCommitted ? 'ready-to-restart' : (finalWasPublished ? 'interrupted' : 'failed');
      storageMove.restartRequired = settingsCommitted;
      storageMove.error = settingsCommitted
        ? `The new storage path is committed, but move status could not be fully saved: ${error.message || 'journal error'}`
        : (finalWasPublished
          ? 'The copied storage tree was published, but the settings update did not finish. Restart the service to reconcile this operation.'
          : (error.message || 'Storage could not be moved.'));
      storageMove.publicationPending = finalWasPublished && !settingsCommitted;
      if (stagingPath && stagingInfo) {
        try {
          const current = await fsp.lstat(stagingPath);
          if (current.dev === stagingInfo.dev && current.ino === stagingInfo.ino) storageMove.stagingPath = stagingPath;
        } catch {}
      }
      try { persistStorageMove(); } catch (journalError) {
        console.error('[DumpBox storage move] Could not persist failure state:', journalError.message);
      }
      maintenance.end();
    }
    try {
      recordAudit(req, {
        action: completed ? 'admin.storage.move.complete' : 'admin.storage.move.failure',
        targetType: 'storage', targetId: jobId, result: completed ? 'success' : 'failure'
      });
    } catch (auditError) {
      // The copy outcome must not be reversed after the configured path was
      // committed; expose the audit outage in the in-memory status and logs.
      storageMove.auditError = 'AUDIT_UNAVAILABLE';
      try { persistStorageMove(); } catch (journalError) {
        console.error('[DumpBox storage move] Could not persist audit failure:', journalError.message);
      }
      console.error('[DumpBox storage move] Terminal outcome audit failed:', auditError.code || 'AUDIT_UNAVAILABLE');
    }
    return storageMove;
  }

  function summary() {
    const settings = serverSettings.get();
    let disk = null;
    try {
      const stat = fs.statfsSync(ACTIVE);
      disk = { totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize };
    } catch {}
    const configuredPath = typeof settings.storagePath === 'string' ? path.resolve(settings.storagePath) : STORAGE;
    let databaseHealthy = false;
    try { databaseHealthy = db.pragma('quick_check').every(row => Object.values(row)[0] === 'ok'); } catch {}
    let storageReady = false;
    try {
      storageReady = fs.statSync(STORAGE).isDirectory();
      fs.accessSync(STORAGE, fs.constants.R_OK | fs.constants.W_OK);
    } catch {}
    const freePercent = disk?.totalBytes ? Math.floor(disk.freeBytes / disk.totalBytes * 100) : null;
    const rooms = db.prepare('SELECT COUNT(*) count FROM drop_rooms WHERE expires_at>?').get(new Date().toISOString()).count;
    const webdavCredentials = db.prepare('SELECT COUNT(*) count FROM webdav_credentials WHERE revoked_at IS NULL').get().count;
    const uploads = db.prepare('SELECT COUNT(*) count FROM upload_requests WHERE revoked_at IS NULL AND expires_at>?').get(new Date().toISOString()).count;
    const universalDropSessions = db.prepare(`SELECT COUNT(*) count FROM universal_drop_sessions
      WHERE revoked_at IS NULL AND closed_at IS NULL AND expires_at>?`).get(new Date().toISOString()).count;
    return {
      storage: { currentPath: STORAGE, configuredPath, changePending: STORAGE !== configuredPath, disk },
      health: { database: databaseHealthy ? 'ready' : 'attention', storage: storageReady ? 'ready' : 'attention', freePercent },
      features: {
        webdavEnabled: settings.webdavEnabled !== false,
        localDropEnabled: settings.localDropEnabled !== false,
        dropRoomsEnabled: settings.dropRoomsEnabled !== false,
        registrationEnabled: settings.registrationEnabled === true,
        trashRetentionDays: settings.trashRetentionDays,
        uploadMaxGb: Number(settings.uploadMaxGb || 20),
        universalDropEnabled: settings.universalDropEnabled === true,
        universalDropMaxFileGb: Number(settings.universalDropMaxFileGb || 2),
        universalDropMaxTotalGb: Number(settings.universalDropMaxTotalGb || 10),
        universalDropPublicBaseUrl: settings.universalDropPublicBaseUrl || null,
        universalDropTunnel: settings.universalDropTunnel || 'none',
        runningUploadMaxGb,
        uploadLimitPending: Number(settings.uploadMaxGb || 20) !== Number(runningUploadMaxGb)
      },
      smb: require('./smb-controller').status({ db, activeRoot: STORAGE }),
      totals: { activeRooms: rooms, activeWebdavCredentials: webdavCredentials, activeUploadLinks: uploads, activeUniversalDropSessions: universalDropSessions },
      volumes: volumes(),
      storageMove: storageMove ? { id: storageMove.id, state: storageMove.state, progress: storageMove.progress, copiedBytes: storageMove.copiedBytes, totalBytes: storageMove.totalBytes, destination: storageMove.destination, stagingPath: storageMove.stagingPath || null, error: storageMove.error, auditError: storageMove.auditError, restartRequired: storageMove.restartRequired } : null,
      storageMoveHistory: storageMoveJournalError ? [] : storageMoveJournal.history().map(move => ({ id: move.id, state: move.state,
        progress: move.progress, destination: move.destination, stagingPath: move.stagingPath || null,
        error: move.error || null, updatedAt: move.updatedAt || null })),
      storageMoveRecoveryError: storageMoveJournalError,
      restartAvailable: Boolean(process.env.INVOCATION_ID)
    };
  }

  app.get('/api/admin/settings', admin, (req, res) => {
    try {
      const data = db.transaction(() => {
        const current = summary();
        recordAudit(req, { action: 'admin.settings.read', targetType: 'settings', targetId: 'summary', result: 'success' });
        return current;
      }).immediate();
      res.set('Cache-Control', 'no-store').json(data);
    } catch (error) {
      console.error('[DumpBox admin settings]', String(error.message || error).slice(0, 200));
      res.status(error.status || 500).json({ error: 'Could not load server settings', ...(error.code ? { code: error.code } : {}) });
    }
  });

  app.get(['/api/admin/backup', '/api/v1/admin/backup'], admin, async (req, res) => {
    let temporaryDirectory;
    let archive;
    let maintenanceStarted = false;
    const backupId = crypto.randomUUID();
    try {
      await maintenance.begin();
      maintenanceStarted = true;
      // Persist intent before any private backup bytes can be returned.
      recordAudit(req,{action:'admin.backup.request',targetType:'backup',targetId:backupId,result:'success'});
      temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'dumpbox-backup-'));
      // mkdtemp already uses 0700 on POSIX; make it explicit and portable.
      await fsp.chmod(temporaryDirectory, 0o700).catch(() => {});
      const databaseCopy = path.join(temporaryDirectory, 'dumpbox.db');
      await db.backup(databaseCopy);
      await fsp.chmod(databaseCopy, 0o600).catch(() => {});
      const settingsPath = path.join(temporaryDirectory, 'server-settings.json');
      const settingsForBackup = scrubBackupSettings(serverSettings.get());
      await fsp.writeFile(settingsPath, `${JSON.stringify(settingsForBackup, null, 2)}\n`, { mode: 0o600 });
      const createdAt = new Date().toISOString();
      const manifest = {
        product: 'DumpBox',
        formatVersion: 1,
        createdAt,
        contents: ['data/dumpbox.db', 'data/server-settings.json', 'storage/'],
        integrity: await createBackupIntegrity({ databasePath: databaseCopy, settingsPath, storagePath: STORAGE }),
        storagePath: STORAGE,
        note: 'NAS folders are mounted separately and are not included.'
      };
      const manifestPath = path.join(temporaryDirectory, 'manifest.json');
      await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

      recordAudit(req,{action:'admin.backup.stream',targetType:'backup',targetId:backupId,result:'success'});
      res.status(200);
      res.set({
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="DumpBox-backup-${createdAt.slice(0, 10)}.zip"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      archive = archiver('zip', { zlib: { level: 0 } });
      archive.on('warning', error => { if (error.code !== 'ENOENT') archive.emit('error', error); });
      archive.append(Buffer.alloc(0), { name: 'storage/' });
      const canonicalStorageRoot = fs.realpathSync(STORAGE);
      for (const item of manifest.integrity.files) {
        let sourcePath;
        let options = {};
        if (item.path === 'data/dumpbox.db') sourcePath = databaseCopy;
        else if (item.path === 'data/server-settings.json') sourcePath = settingsPath;
        else if (item.path.startsWith('storage/')) {
          const relative = item.path.slice('storage/'.length);
          sourcePath = path.join(STORAGE, ...relative.split('/'));
          options = { confinedRoot: canonicalStorageRoot };
        } else throw new Error('Backup manifest contains an unsupported payload path.');
        archive.append(createVerifiedBackupStream(sourcePath, item, options), { name: item.path });
      }
      // Never export the session signing secret. A backup must not be able to
      // mint sessions for the server it came from.
      archive.append(await fsp.readFile(manifestPath), { name: 'manifest.json' });
      const responseFinished = pipeline(archive, res);
      archive.finalize();
      await responseFinished;
    } catch (error) {
      recordAuditFailure(req,{action:'admin.backup.create',targetType:'backup',targetId:backupId,result:'failure'});
      if (!res.headersSent) res.status(error.status || 500).json({
        error: error.status === 503 ? 'Backup is unavailable because its audit record could not be saved.' : 'Could not create a server backup.',
        ...(error.code ? { code: error.code } : {})
      });
      else res.destroy(error);
      console.error('[DumpBox backup]', error.message);
    } finally {
      if (archive && !archive.destroyed) archive.destroy();
      if (maintenanceStarted) maintenance.end();
      if (temporaryDirectory) await fsp.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
    }
  });

  app.post(['/api/admin/restore', '/api/v1/admin/restore'], admin, restoreUploadMiddleware, async (req, res) => {
    let stageRoot;
    let stagedDb;
    let maintenanceStarted = false;
    let restarting = false;
    let temporaryMarker;
    const restoreId = crypto.randomBytes(10).toString('hex');
    try {
      if (!process.env.INVOCATION_ID) return res.status(503).json({ error: 'Restore needs a service manager that can restart DumpBox.' });
      if (!req.file) return res.status(400).json({ error: 'Choose a DumpBox backup ZIP file.' });
      const id = restoreId;
      stageRoot = await fsp.mkdtemp(path.join(path.dirname(STORAGE), `.dumpbox-restore-${id}-`));
      const manifest = await extractBackup(req.file.path, stageRoot);
      let restoredSettings;
      try { restoredSettings = JSON.parse(await fsp.readFile(path.join(stageRoot, 'data', 'server-settings.json'), 'utf8')); }
      catch { throw new Error('Backup server settings could not be read.'); }
      try { restoredSettings = serverSettings.validateSettings(restoredSettings); }
      catch { throw new Error('Backup contains invalid server settings.'); }
      if (!manifest || manifest.product !== 'DumpBox' || manifest.formatVersion !== 1) throw new Error('This DumpBox backup format is not supported.');

      const restoredDatabasePath = path.join(stageRoot, 'data', 'dumpbox.db');
      require('./restore-validation').validateAndMigrateRestoredDatabase(restoredDatabasePath, {
        backupDir: path.join(stageRoot, 'migration-backups')
      });
      await syncTree(stageRoot);
      syncDirectory(path.dirname(stageRoot));

      stagedDb = path.join(serverSettings.DATA, `.restore-${id}.db`);
      await fsp.copyFile(restoredDatabasePath, stagedDb, fs.constants.COPYFILE_EXCL);
      await fsp.chmod(stagedDb, 0o600);
      syncFile(stagedDb);
      syncDirectory(serverSettings.DATA);
      const rollbackStorage = `${STORAGE}.before-restore-${id}`;
      const rollbackDb = `${path.join(serverSettings.DATA, 'dumpbox.db')}.before-restore-${id}`;
      const marker = {
        id,
        stageRoot,
        stagedDb,
        rollbackStorage,
        rollbackDb,
        originalSettings: serverSettings.get()
      };
      await maintenance.begin();
      maintenanceStarted = true;
      const markerCommit = await writeAuditedRestoreMarker({ audit, req, dataDir: serverSettings.DATA, id, marker });
      temporaryMarker = markerCommit.temporaryMarker;
      restarting = true;
      syncDirectory(serverSettings.DATA);
      res.status(202).json({ ok: true, restarting: true, message: 'Backup checked. DumpBox is restoring it and restarting.' });
      // ref'd: the restart must fire even with no other active handles.
      setTimeout(() => process.exit(1), 400);
    } catch (error) {
      recordAuditFailure(req,{action:'admin.restore.request',targetType:'backup',targetId:restoreId,result:'failure'});
      if (maintenanceStarted && !restarting) maintenance.end();
      if (!res.headersSent) res.status(error.status || 400).json({ error: error.message || 'Could not restore that backup.', ...(error.code ? { code: error.code } : {}) });
      if (restarting) setTimeout(() => process.exit(1), 400);
      console.error('[DumpBox restore]', error.message);
    } finally {
      if (req.file?.path) await fsp.rm(req.file.path, { force: true }).catch(() => {});
      if (!restarting && stageRoot) await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      if (!restarting && stagedDb) await fsp.rm(stagedDb, { force: true }).catch(() => {});
      if (temporaryMarker) await fsp.rm(temporaryMarker, { force: true }).catch(() => {});
    }
  });

  app.patch('/api/admin/settings/features', admin, (req, res) => {
    const patch = {};
    for (const key of ['webdavEnabled', 'localDropEnabled', 'dropRoomsEnabled', 'registrationEnabled', 'universalDropEnabled']) {
      if (req.body?.[key] !== undefined) {
        if (typeof req.body[key] !== 'boolean') return res.status(400).json({ error: `Invalid ${key} setting` });
        patch[key] = req.body[key];
      }
    }
    if (req.body?.uploadMaxGb !== undefined) {
      const value = Number(req.body.uploadMaxGb);
      if (!Number.isFinite(value) || value < 1 || value > 1024) return res.status(400).json({ error: 'Upload limit must be between 1 and 1024 GB' });
      patch.uploadMaxGb = value;
    }
    for (const key of ['universalDropMaxFileGb', 'universalDropMaxTotalGb']) {
      if (req.body?.[key] !== undefined) {
        const value = Number(req.body[key]);
        if (!Number.isFinite(value) || value < 1 || value > 1024) return res.status(400).json({ error: 'Universal Drop limits must be between 1 and 1024 GB' });
        patch[key] = value;
      }
    }
    if (req.body?.universalDropPublicBaseUrl !== undefined) {
      const raw = req.body.universalDropPublicBaseUrl;
      if (raw !== null && raw !== '') {
        if (typeof raw !== 'string') return res.status(400).json({ error: 'Public base URL must be an https URL' });
        let parsed;
        try { parsed = new URL(raw); } catch { return res.status(400).json({ error: 'Public base URL must be an https URL' }); }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
          return res.status(400).json({ error: 'Public base URL must be an https origin only, without a path, credentials, query or fragment' });
        }
        patch.universalDropPublicBaseUrl = parsed.origin;
      } else patch.universalDropPublicBaseUrl = null;
    }
    if (req.body?.universalDropTunnel !== undefined) {
      if (!['none', 'tailscale-funnel'].includes(req.body.universalDropTunnel)) return res.status(400).json({ error: 'Unknown tunnel provider' });
      patch.universalDropTunnel = req.body.universalDropTunnel;
    }
    if (req.body?.trashRetentionDays !== undefined) {
      const value = Number(req.body.trashRetentionDays);
      if (!Number.isSafeInteger(value) || value < 0 || value > 3650) return res.status(400).json({ error: 'Trash retention must be an integer from 0 to 3650 days; 0 disables automatic cleanup' });
      patch.trashRetentionDays = value;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'Choose a setting to update' });
    try {
      featureSettingsUpdater.update(req, patch);
      res.json({ ok: true, settings: summary() });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[DumpBox feature settings] Update failed:', String(error.message || error).slice(0, 200));
      res.status(status).json({ error: status >= 500 ? 'Could not save server feature settings.' : error.message });
    }
  });

  // External NAS root configuration was removed (DumpBox is the storage server
  // itself). This endpoint is retired; nothing is silently changed or applied.
  app.put('/api/admin/settings/nas-roots', admin, (req, res) => {
    res.status(410).json({
      error: 'External NAS roots are no longer supported. DumpBox is the storage server; use Network Access in Server Admin for SMB/WebDAV.',
      code: 'NAS_ROOTS_REMOVED'
    });
  });

  app.post('/api/admin/storage/move', admin, (req, res) => {
    if (storageMoveJournalError) return res.status(503).json({ error: 'Storage moves are disabled because their recovery journal needs repair.', code: storageMoveJournalError });
    if (storageMove && ['preparing', 'copying', 'ready-to-restart'].includes(storageMove.state)) return res.status(409).json({ error: 'A storage move is already active.' });
    const mountPath = String(req.body?.mountPath || '');
    const available = volumes().some(volume => volume.path === path.resolve(mountPath));
    if (!available) return res.status(400).json({ error: 'Choose a detected drive. Refresh the page to load available drives.' });
    const id = crypto.randomBytes(12).toString('hex');
    try {
      recordAudit(req, { action: 'admin.storage.move.start', targetType: 'storage', targetId: id, result: 'success' });
    } catch {
      return res.status(503).json({ error: 'Storage was not moved because its audit record could not be saved.', code: 'AUDIT_UNAVAILABLE' });
    }
    storageMove = { id, state: 'preparing', progress: 0, copiedBytes: 0, totalBytes: 0, source: path.resolve(STORAGE), destination: path.join(path.resolve(mountPath), 'DumpBox'), mountPath: path.resolve(mountPath), error: null, auditError: null, restartRequired: false };
    try { persistStorageMove(); }
    catch (error) {
      storageMoveJournalError = 'STORAGE_MOVE_JOURNAL_UNAVAILABLE';
      return res.status(503).json({ error: 'Storage was not moved because its recovery journal could not be saved.', code: 'STORAGE_MOVE_JOURNAL_UNAVAILABLE' });
    }
    runStorageMove(mountPath, id, req).catch(error => console.error('[DumpBox storage move]', error.message));
    res.status(202).json({ ok: true, id });
  });

  app.post('/api/admin/server/restart', admin, (req, res) => {
    if (!process.env.INVOCATION_ID) return res.status(503).json({ error: 'Server restart is not available from this installation.' });
    if (storageMove && ['preparing', 'copying', 'publishing'].includes(storageMove.state)) return res.status(409).json({ error: 'Wait for the storage copy to finish before restarting.' });
    if (storageMove?.state === 'failed') return res.status(409).json({ error: 'The storage move failed. Refresh the page before restarting.' });
    audit?.record(req,{action:'admin.server.restart',targetType:'server',result:'success'});
    res.status(202).json({ ok: true, restarting: true });
    // ref'd: the restart must fire even with no other active handles.
    setTimeout(() => process.exit(1), 400);
  });
};

module.exports.scrubBackupSettings = scrubBackupSettings;
