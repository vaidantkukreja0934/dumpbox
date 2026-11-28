'use strict';

/**
 * DumpBox legacy→subtree data migration engine (Phase 2G / blueprint stage F).
 *
 * Converts legacy flat storage (`files.storage_root='legacy'`, physical files
 * at ACTIVE/<stored_name>) into per-user subtrees (ACTIVE/u<id>/<stored_name>)
 * recorded explicitly, resumably, and reversibly. Originals are never deleted.
 *
 * Design invariants:
 *  - The engine is fully synchronous and stateful; every durable transition is
 *    committed in the same better-sqlite3 transaction that updates the job row.
 *  - A single job row (`migration_jobs`) holds the manifest (JSON) and state.
 *  - Files are copied to a hidden staging directory OUTSIDE the ACTIVE root
 *    (sibling `.dumpbox-migration-staging/<jobId>/…` on the same filesystem)
 *    so cutover uses atomic renames on the same filesystem while staging stays
 *    invisible to the SMB share, listings, WebDAV, reconciliation, and the
 *    integrity checker. Staging is engine-owned: paths are validated for
 *    containment and symlink escapes are rejected.
 *  - Cutover never overwrites an unexpected destination; destinations are
 *    hashed before adoption.
 *  - Rollback only relocates a destination after proving it is still the
 *    regular file this engine migrated (SHA-256 match); anything else is left
 *    in place and reported as `rollback_conflict`.
 *  - Per-job exclusive locking is stored in the SQLite job row with a TTL so
 *    a crashed worker cannot leave a permanent stale lock, and long file
 *    copies never hold a database transaction open.
 *  - Legacy originals are never modified, moved, or deleted by this engine.
 *  - No operation crosses user boundaries: destinations derive from the row's
 *    user_id only.
 *  - The engine never guesses ownership of ambiguous data; it reports orphans,
 *    empty directories, and conflicts and leaves them untouched.
 *  - Jobs created before the staging relocation (staging previously at
 *    ACTIVE/.dumpbox-migration-staging) are recovered automatically when safe
 *    (same-filesystem atomic rename of the whole legacy staging tree); when an
 *    automatic relocation cannot be proven safe the engine reports a blocked
 *    migration requiring explicit operator recovery and refuses to run.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const ownership = require('./storage-ownership');
const { createInodeMap } = require('./inode-map');
const { SYSTEM_ACTOR } = require('./storage-reconciler');

const STAGING_DIR_NAME = '.dumpbox-migration-staging';
const JOB_STATES = new Set([
  'inventory', 'copying', 'verifying', 'cutover_ready', 'cutover', 'done',
  'rolled_back', 'failed', 'low_space',
]);
const LOCK_TTL_MS = 60 * 1000;
const LOW_SPACE_SLACK_BYTES = 8 * 1024 * 1024;
const RECOVERY_BLOCKED_CODE = 'LEGACY_STAGING_CONFLICT';

class LowSpaceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LowSpaceError';
    this.code = 'LOW_SPACE';
  }
}

class LockLostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LockLostError';
    this.code = 'LOCK_LOST';
  }
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filename) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filename, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function safeLstat(filename) {
  try {
    const info = fs.lstatSync(filename);
    return { ok: true, info };
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, missing: true };
    return { ok: false, error };
  }
}

function realpathWithin(root, filename) {
  const realRoot = fs.realpathSync(root);
  const realFile = fs.realpathSync(filename);
  if (realFile === realRoot) return true;
  return realFile.startsWith(realRoot + path.sep);
}

function listDir(dir) {
  return fs.readdirSync(dir, { withFileTypes: true });
}

/**
 * Probe the device identity of the filesystem containing `dir` by creating a
 * short-lived scratch file (unpredictable name, mode 0600) and comparing
 * `stat.dev`. The scratch file is always removed, including on error paths.
 * Never assumes filesystem type or block size implies same-device placement.
 */
function probeDeviceId(dir) {
  const scratch = path.join(
    dir,
    `.dumpbox-devprobe-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(scratch, Buffer.alloc(0), { mode: 0o600, flag: 'wx' });
    return fs.lstatSync(scratch).dev;
  } finally {
    try {
      fs.unlinkSync(scratch);
    } catch {}
  }
}

/**
 * True when both directories resolve onto the same device (same `stat.dev`).
 * Throws if either probe cannot complete; fail closed.
 */
function sameDevice(a, b) {
  const devA = probeDeviceId(a);
  const devB = probeDeviceId(b);
  if (devA === undefined || devB === undefined || devA === null || devB === null) {
    throw new Error('Could not verify filesystem device identity');
  }
  return devA === devB;
}

/**
 * Recursively remove a directory without ever following a symlink. Any
 * symlink encountered is unlinked (removed as a link), never followed.
 */
function removeTreeSafe(dir) {
  const info = fs.lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fs.unlinkSync(dir);
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeTreeSafe(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(dir);
}

/**
 * @typedef {Object} MigrationJob
 * @property {string} id
 * @property {string} state
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string} manifest  JSON string
 * @property {number} progress
 * @property {number} total
 * @property {string|null} error
 * @property {string|null} lockOwner
 * @property {number|null} lockTakenAt
 */

class DataMigrationEngine {
  /**
   * @param {object} options
   * @param {import('better-sqlite3').Database} options.db
   * @param {object} options.audit   audit module (record(req, event))
   * @param {string} options.activeRoot
   * @param {string} options.trashRoot
   * @param {string} [options.stagingRoot]  default: sibling of activeRoot
   * @param {(bytes:number)=>number} [options.freeSpaceProvider]
   * @param {object} [options.hooks]  test-only cutover/rollback seam hooks
   */
  constructor({ db, audit, activeRoot, trashRoot, stagingRoot, freeSpaceProvider, hooks, lockTtlMs, nowFn, deviceProbe }) {
    assert.ok(db && typeof db.prepare === 'function', 'DB required');
    assert.ok(typeof activeRoot === 'string' && path.isAbsolute(activeRoot), 'activeRoot required');
    assert.ok(typeof trashRoot === 'string' && path.isAbsolute(trashRoot), 'trashRoot required');
    this.db = db;
    this.audit = audit || {
      record() {},
    };
    this.activeRoot = fs.realpathSync(activeRoot);
    this.trashRoot = fs.realpathSync(trashRoot);
    this.hooks = hooks && typeof hooks === 'object' ? hooks : {};
    this.lockTtlMs = Number.isSafeInteger(lockTtlMs) && lockTtlMs > 0 ? lockTtlMs : LOCK_TTL_MS;
    this.now = typeof nowFn === 'function' ? nowFn : Date.now;
    this._lastRenew = 0;
    this.deviceProbe = typeof deviceProbe === 'function' ? deviceProbe : sameDevice;

    // Resolve and validate the staging root: a sibling of the ACTIVE root on
    // the same filesystem, never inside ACTIVE, never a symlink escape.
    const siblingBase = path.dirname(this.activeRoot);
    const resolvedStaging = stagingRoot
      ? fs.realpathSync(path.dirname(stagingRoot))
      : siblingBase;
    if (!stagingRoot) {
      this.stagingRoot = path.join(siblingBase, STAGING_DIR_NAME);
    } else {
      if (!path.isAbsolute(stagingRoot)) throw new Error('stagingRoot must be absolute');
      if (!realpathWithin(resolvedStaging, path.join(resolvedStaging, path.basename(stagingRoot)))) {
        throw new Error('stagingRoot escapes its configured parent');
      }
      this.stagingRoot = path.join(resolvedStaging, path.basename(stagingRoot));
    }
    if (this.stagingRoot === this.activeRoot || this.stagingRoot === this.trashRoot) {
      throw new Error('stagingRoot must be distinct from active and trash roots');
    }
    // Genuine same-device verification. Fail closed if not provable.
    // Probe the staging root itself when it already exists; otherwise probe
    // its parent (a not-yet-created directory cannot be probed directly).
    const stagingProbeState = safeLstat(this.stagingRoot);
    const stagingProbeTarget = stagingProbeState.ok ? this.stagingRoot : path.dirname(this.stagingRoot);
    if (!this.deviceProbe(this.activeRoot, stagingProbeTarget)) {
      throw new Error('stagingRoot must be on the same filesystem as the active root');
    }
    const stagingInfo = safeLstat(this.stagingRoot);
    if (stagingInfo.ok && (stagingInfo.info.isSymbolicLink() || !stagingInfo.info.isDirectory())) {
      throw new Error('stagingRoot exists and is not a real directory');
    }
    if (stagingInfo.missing) fs.mkdirSync(this.stagingRoot, { recursive: true, mode: 0o700 });

    this.inodes = createInodeMap(db);
    this.freeSpaceProvider = freeSpaceProvider || (() => {
      const stats = fs.statfsSync(this.activeRoot);
      return stats.bavail * stats.bsize;
    });
    this.recoveryBlocked = null;
    this._ensureTable();
    this._recoverLegacyStaging();
  }

  _ensureTable() {
    // v28/v29 own the table; keep a guard for standalone use without migrations.
    const exists = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_jobs'"
    ).get();
    if (!exists) {
      this.db.exec(`
        CREATE TABLE migration_jobs (
          id TEXT PRIMARY KEY,
          state TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          manifest TEXT NOT NULL,
          progress INTEGER NOT NULL DEFAULT 0,
          total INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          lock_owner TEXT,
          lock_taken_at INTEGER
        );
        CREATE INDEX idx_migration_jobs_created ON migration_jobs(created_at);
      `);
      return;
    }
    const columns = this.db.prepare('PRAGMA table_info(migration_jobs)').all()
      .map(c => c.name);
    if (!columns.includes('lock_owner')) {
      this.db.exec('ALTER TABLE migration_jobs ADD COLUMN lock_owner TEXT');
    }
    if (!columns.includes('lock_taken_at')) {
      this.db.exec('ALTER TABLE migration_jobs ADD COLUMN lock_taken_at INTEGER');
    }
  }

  _recoverLegacyStaging() {
    const legacy = path.join(this.activeRoot, STAGING_DIR_NAME);
    const legacyInfo = safeLstat(legacy);
    if (legacyInfo.missing) return;
    if (!legacyInfo.ok) {
      this.recoveryBlocked = {
        code: RECOVERY_BLOCKED_CODE,
        message: `Legacy staging cannot be inspected: ${legacyInfo.error.message}`,
      };
      return;
    }
    if (legacyInfo.info.isSymbolicLink() || !legacyInfo.info.isDirectory()) {
      this.recoveryBlocked = {
        code: RECOVERY_BLOCKED_CODE,
        path: fs.realpathSync(legacy),
        message: 'Legacy staging exists but is not a real directory; manual recovery required. Remove or repair the path before any migration operations.',
      };
      return;
    }
    const newInfo = safeLstat(this.stagingRoot);
    if (newInfo.ok) {
      const newEntries = fs.readdirSync(this.stagingRoot);
      if (newEntries.length > 0) {
        this.recoveryBlocked = {
          code: RECOVERY_BLOCKED_CODE,
          path: fs.realpathSync(this.stagingRoot),
          entries: newEntries.slice(0, 20),
          message: `New staging location is already occupied (${newEntries.length} entr${newEntries.length === 1 ? 'y' : 'ies'}); automatic relocation refused. Manual resolution required before any migration operations.`,
        };
        return;
      }
      fs.rmdirSync(this.stagingRoot);
    }
    try {
      fs.renameSync(legacy, this.stagingRoot);
    } catch (error) {
      this.recoveryBlocked = {
        code: RECOVERY_BLOCKED_CODE,
        path: fs.realpathSync(legacy),
        message: `Automatic relocation of legacy staging failed: ${error.message}. Manual recovery required.`,
      };
    }
  }

  _assertNotBlocked() {
    if (this.recoveryBlocked) {
      throw new Error(`Migration engine blocked: ${this.recoveryBlocked.message}`);
    }
  }

  _now() {
    return new Date().toISOString();
  }

  _saveJob(job, { manifestOverride, stateOverride, errorOverride, progressOverride, totalOverride, lockOwner } = {}) {
    const updated = this._now();
    if (lockOwner !== undefined) {
      // Ownership-guarded job-row write. The UPDATE is conditional on the
      // current lock_owner; a worker that lost its lock cannot overwrite the
      // new owner's state/manifest/progress. Renewing lock_taken_at here
      // doubles as a heartbeat at every durable transition.
      const result = this.db.prepare(`
        UPDATE migration_jobs
           SET state=?, updated_at=?, manifest=?, progress=?, total=?, error=?, lock_taken_at=?
         WHERE id=? AND lock_owner=?
      `).run(
        stateOverride ?? job.state,
        updated,
        manifestOverride !== undefined ? manifestOverride : job.manifestRaw,
        progressOverride !== undefined ? progressOverride : job.progress,
        totalOverride !== undefined ? totalOverride : job.total,
        errorOverride === undefined ? job.error : errorOverride,
        this.now(),
        job.id,
        lockOwner,
      );
      if (result.changes === 0) {
        throw new LockLostError('Migration lock ownership lost while saving job state.');
      }
    } else {
      this.db.prepare(`
        UPDATE migration_jobs
           SET state=?, updated_at=?, manifest=?, progress=?, total=?, error=?
         WHERE id=?
      `).run(
        stateOverride ?? job.state,
        updated,
        manifestOverride !== undefined ? manifestOverride : job.manifestRaw,
        progressOverride !== undefined ? progressOverride : job.progress,
        totalOverride !== undefined ? totalOverride : job.total,
        errorOverride === undefined ? job.error : errorOverride,
        job.id,
      );
    }
    job.state = stateOverride ?? job.state;
    job.updatedAt = updated;
    if (manifestOverride !== undefined) job.manifestRaw = manifestOverride;
    if (progressOverride !== undefined) job.progress = progressOverride;
    if (totalOverride !== undefined) job.total = totalOverride;
    if (errorOverride !== undefined) job.error = errorOverride;
  }

  _loadJob(id) {
    const row = this.db.prepare('SELECT * FROM migration_jobs WHERE id=?').get(id);
    if (!row) return null;
    return {
      id: row.id,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      manifestRaw: row.manifest,
      manifest: JSON.parse(row.manifest),
      progress: Number(row.progress),
      total: Number(row.total),
      error: row.error,
      lockOwner: row.lock_owner,
      lockTakenAt: row.lock_taken_at == null ? null : Number(row.lock_taken_at),
    };
  }

  _createJob() {
    const id = randomBytes(16).toString('hex');
    const now = this._now();
    const manifest = {
      format: 1,
      createdAt: now,
      jobId: id,
      items: [],
      dirs: [],
      orphans: [],
      emptyDirs: [],
      counts: { files: 0, bytes: 0, orphans: 0, emptyDirs: 0 },
      progress: { bytesCopied: 0, bytesTotal: 0 },
    };
    this.db.prepare(`
      INSERT INTO migration_jobs(id, state, created_at, updated_at, manifest, progress, total, error)
      VALUES (?, 'inventory', ?, ?, ?, 0, 0, NULL)
    `).run(id, now, now, JSON.stringify(manifest));
    return this._loadJob(id);
  }

  /**
   * Per-job exclusive lock stored in the job row. TTL-expiring so a crashed
   * worker cannot leave a permanent stale lock. Never spans long file copies
   * (no database transaction is held during copies).
   */
  _acquireJobLock(jobId) {
    const owner = randomBytes(16).toString('hex');
    const now = this.now();
    const result = this.db.prepare(`
      UPDATE migration_jobs
         SET lock_owner=?, lock_taken_at=?
       WHERE id=? AND (
         lock_owner IS NULL OR lock_taken_at IS NULL OR ? >= (lock_taken_at + ?)
       )
    `).run(owner, now, jobId, now, this.lockTtlMs);
    if (result.changes === 0) {
      const row = this.db.prepare('SELECT lock_owner,lock_taken_at FROM migration_jobs WHERE id=?').get(jobId);
      return { acquired: false, owner: row && row.lock_owner, takenAt: row && row.lock_taken_at };
    }
    this._lastRenew = now;
    return { acquired: true, owner };
  }

  _releaseJobLock(jobId, owner) {
    this.db.prepare(`
      UPDATE migration_jobs
         SET lock_owner=NULL, lock_taken_at=NULL
       WHERE id=? AND lock_owner=?
    `).run(jobId, owner);
  }

  /**
   * Renew the caller's lock. Returns false when ownership was lost (another
   * worker acquired the job after a TTL expiry).
   */
  _renewJobLock(jobId, owner) {
    const result = this.db.prepare(`
      UPDATE migration_jobs
         SET lock_taken_at=?
       WHERE id=? AND lock_owner=?
    `).run(this.now(), jobId, owner);
    return result.changes === 1;
  }

  /**
   * Safe checkpoint: renew when a renewal is due (about one third of the TTL,
   * but never more frequently than every second). If ownership was lost,
   * abort before the next state-changing or filesystem operation.
   */
  _checkpoint(jobId, owner) {
    const now = this.now();
    const intervalMs = Math.max(1, Math.floor(this.lockTtlMs / 3));
    if (now - this._lastRenew < intervalMs) {
      return;
    }
    if (!this._renewJobLock(jobId, owner)) {
      throw new LockLostError('Migration lock ownership lost (another worker acquired the job).');
    }
    this._lastRenew = now;
  }

  /**
   * Read-only inventory pass. Never mutates storage.
   */
  startInventory() {
    this._assertNotBlocked();

    // Atomic claim: the active-job lookup and creation happen inside a single
    // SQLite transaction so two workers/connections cannot create competing
    // jobs. The inventory filesystem scan runs after the claim, outside the
    // transaction.
    const claimTx = this.db.transaction(() => {
      const existing = this.db.prepare(
        'SELECT id,state FROM migration_jobs ORDER BY created_at DESC LIMIT 1'
      ).get();
      if (existing && JOB_STATES.has(existing.state) && existing.state !== 'done' && existing.state !== 'rolled_back') {
        return { existing };
      }
      const job = this._createJob();
      return { job };
    });
    const claim = claimTx();
    if (claim.existing) {
      return { job: this._loadJob(claim.existing.id), alreadyExists: true };
    }

    const job = claim.job;
    const manifest = job.manifest;

    const rows = this.db.prepare(`
      SELECT f.id, f.stored_name, f.size, f.folder, f.user_id
        FROM files f
       WHERE f.storage_root = 'legacy' AND f.trashed_at IS NULL
       ORDER BY f.id
    `).all();

    const seenStored = new Set();
    for (const row of rows) {
      const srcRel = row.stored_name;
      if (seenStored.has(srcRel)) {
        // Defensive: duplicates in legacy storage are impossible by schema,
        // but never guess.
        manifest.counts.orphans += 1;
        manifest.orphans.push({ type: 'duplicate_row', storedName: srcRel, fileId: row.id });
        continue;
      }
      seenStored.add(srcRel);

      const srcPath = path.join(this.activeRoot, srcRel);
      const dstRel = ownership.subtreeRel(row.user_id, ownership.logicalToSubtreeRel(row.folder, srcRel));
      const stat = safeLstat(srcPath);
      if (stat.missing) {
        manifest.items.push({
          id: row.id, user: row.user_id, srcRel, dstRel,
          size: row.size, sha256: null, srcStat: null,
          prev: { folder: row.folder, storageRoot: 'legacy' },
          state: 'missing', reason: 'Source file is missing on disk.',
        });
        continue;
      }
      if (!stat.ok) {
        manifest.items.push({
          id: row.id, user: row.user_id, srcRel, dstRel,
          size: row.size, sha256: null, srcStat: null,
          prev: { folder: row.folder, storageRoot: 'legacy' },
          state: 'unsafe', reason: `Source cannot be read: ${stat.error.message}`,
        });
        continue;
      }
      if (stat.info.isSymbolicLink() || !stat.info.isFile()) {
        manifest.items.push({
          id: row.id, user: row.user_id, srcRel, dstRel,
          size: row.size, sha256: null, srcStat: null,
          prev: { folder: row.folder, storageRoot: 'legacy' },
          state: 'unsafe', reason: 'Source is a symbolic link or not a regular file.',
        });
        continue;
      }

      manifest.items.push({
        id: row.id, user: row.user_id, srcRel, dstRel,
        size: row.size, sha256: null,
        srcStat: { size: stat.info.size, mtimeMs: stat.info.mtimeMs },
        prev: { folder: row.folder, storageRoot: 'legacy' },
        state: 'pending', reason: '',
      });
      manifest.counts.files += 1;
      manifest.counts.bytes += row.size;
    }

    // Orphans: top-level files not referenced by any row.
    const ownerSegments = new Set();
    for (const entry of listDir(this.activeRoot)) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory() && ownership.isOwnerSegment(entry.name)) {
        ownerSegments.add(entry.name);
        continue;
      }
      if (entry.isFile() && !seenStored.has(entry.name)) {
        manifest.orphans.push({ type: 'orphan_file', name: entry.name });
        manifest.counts.orphans += 1;
      }
      if (entry.isDirectory() && listDir(path.join(this.activeRoot, entry.name)).length === 0) {
        manifest.emptyDirs.push(entry.name);
        manifest.counts.emptyDirs += 1;
      }
    }

    manifest.progress.bytesTotal = manifest.counts.bytes;
    this._saveJob(job, {
      manifestOverride: JSON.stringify(manifest),
      stateOverride: 'copying',
      progressOverride: 0,
      totalOverride: manifest.counts.bytes,
    });
    return { job, alreadyExists: false };
  }

  _currentJob(requiredStates) {
    const row = this.db.prepare(
      'SELECT id,state FROM migration_jobs ORDER BY created_at DESC LIMIT 1'
    ).get();
    if (!row) throw new Error('No migration job exists yet.');
    if (requiredStates && !requiredStates.includes(row.state)) {
      throw new Error(`Migration job ${row.id} is in state ${row.state}; expected ${requiredStates.join('/')}.`);
    }
    return this._loadJob(row.id);
  }

  _writeItemManifest(job, lockOwner) {
    this._saveJob(job, { manifestOverride: JSON.stringify(job.manifest), lockOwner });
  }

  _hashFile(filename) {
    return sha256File(filename);
  }

  _destState(item) {
    const dstPath = path.join(this.activeRoot, item.dstRel);
    const stat = safeLstat(dstPath);
    if (stat.missing) return { kind: 'absent' };
    if (!stat.ok) return { kind: 'error', error: stat.error };
    if (stat.info.isSymbolicLink() || !stat.info.isFile()) {
      return { kind: 'conflict', reason: 'Destination exists and is not a regular file.' };
    }
    const hash = this._hashFile(dstPath);
    if (item.sha256 !== null && hash === item.sha256) {
      return { kind: 'identical', hash };
    }
    return { kind: 'conflict', reason: 'Destination already exists with different content.' };
  }

  _stagedPath(jobId, dstRel) {
    return path.join(this.stagingRoot, jobId, dstRel);
  }

  _copyItem(job, item, owner) {
    const srcPath = path.join(this.activeRoot, item.srcRel);
    const stagedPath = this._stagedPath(job.id, item.dstRel);
    fs.mkdirSync(path.dirname(stagedPath), { recursive: true });

    const tmp = stagedPath + '.tmp';
    try {
      fs.copyFileSync(srcPath, tmp, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === 'ENOSPC') {
        try { fs.unlinkSync(tmp); } catch {}
        throw new LowSpaceError(`No space left while staging ${item.srcRel}`);
      }
      if (error.code !== 'EEXIST') throw error;
      try { fs.unlinkSync(tmp); } catch {}
      try {
        fs.copyFileSync(srcPath, tmp);
      } catch (retryError) {
        if (retryError.code === 'ENOSPC') {
          try { fs.unlinkSync(tmp); } catch {}
          throw new LowSpaceError(`No space left while staging ${item.srcRel}`);
        }
        throw retryError;
      }
    }
    const hash = this._hashFile(tmp);
    if (hash !== item.sha256) {
      // One retry for transient corruption; otherwise fail the job.
      const retryHash = this._hashFile(srcPath);
      if (retryHash !== item.sha256) {
        fs.unlinkSync(tmp);
        item.state = 'changed';
        item.reason = 'Source file changed during migration (hash mismatch).';
        return;
      }
      try {
        fs.copyFileSync(srcPath, tmp);
      } catch (retryError) {
        if (retryError.code === 'ENOSPC') {
          try { fs.unlinkSync(tmp); } catch {}
          throw new LowSpaceError(`No space left while staging ${item.srcRel}`);
        }
        throw retryError;
      }
      const secondHash = this._hashFile(tmp);
      if (secondHash !== item.sha256) {
        fs.unlinkSync(tmp);
        throw new Error(`Staged copy failed hash verification for ${item.srcRel}`);
      }
    }
    fs.renameSync(tmp, stagedPath);
    item.state = 'staged';
    item.sha256 = hash;
    this._checkpoint(job.id, owner);
  }

  /**
   * Copy the next batch of items into staging.
   * @param {object} options
   * @param {number} [options.limitBytes]  conservative upper bound per call
   * @returns {object} summary
   */
  copyNextBatch({ limitBytes = 64 * 1024 * 1024 } = {}) {
    this._assertNotBlocked();
    const job = this._currentJob(['copying', 'low_space']);
    const manifest = job.manifest;

    const lock = this._acquireJobLock(job.id);
    if (!lock.acquired) {
      return { jobId: job.id, state: job.state, busy: true, lockOwner: lock.owner };
    }
    try {
      if (job.state === 'low_space') {
        this._saveJob(job, { stateOverride: 'copying', errorOverride: null, lockOwner: lock.owner });
      }
      let copied = 0;
      let skipped = 0;
      const freeBytes = this.freeSpaceProvider();

      for (const item of manifest.items) {
        if (copied >= limitBytes) break;
        if (item.state === 'staged' || item.state === 'dest_identical') continue;
        if (item.state !== 'pending') continue;

        // Renew the job lock before any per-item filesystem work; abort if
        // ownership was lost (TTL expired and another worker took over).
        this._checkpoint(job.id, lock.owner);

        // Re-check the source before copying.
        const srcPath = path.join(this.activeRoot, item.srcRel);
        const stat = safeLstat(srcPath);
        if (stat.missing) {
          item.state = 'missing';
          item.reason = 'Source file disappeared after inventory.';
          skipped += 1;
          continue;
        }
        if (!stat.ok || stat.info.isSymbolicLink() || !stat.info.isFile()) {
          item.state = 'unsafe';
          item.reason = 'Source changed into a non-regular file (or unreadable).';
          skipped += 1;
          continue;
        }
        if (stat.info.size !== item.srcStat.size || stat.info.mtimeMs !== item.srcStat.mtimeMs) {
          item.state = 'changed';
          item.reason = 'Source file changed after inventory (size or mtime).';
          skipped += 1;
          continue;
        }

        // Hash the source once if we never have (inventory kept it lazy).
        if (item.sha256 === null) {
          item.sha256 = this._hashFile(srcPath);
        }

        // Destination checks.
        const dest = this._destState(item);
        if (dest.kind === 'conflict') {
          item.state = 'conflict';
          item.reason = dest.reason;
          skipped += 1;
          continue;
        }
        if (dest.kind === 'identical') {
          item.state = 'dest_identical';
          item.reason = 'Destination already contains an identical verified copy.';
          continue;
        }
        if (dest.kind === 'error') {
          item.state = 'unsafe';
          item.reason = `Destination check failed: ${dest.error.message}`;
          skipped += 1;
          continue;
        }

        // Batch-level low-space guard: estimate remaining work and stop safely
        // before exhausting the filesystem.
        const remaining = manifest.items
          .filter(e => e.state === 'pending')
          .reduce((sum, e) => sum + (e.size || 0), 0);
        if (freeBytes < remaining + item.size + LOW_SPACE_SLACK_BYTES) {
          job.error = 'LOW_SPACE: estimated remaining migration work exceeds available space; batch stopped safely.';
          this._saveJob(job, {
            stateOverride: 'low_space',
            errorOverride: job.error,
            lockOwner: lock.owner,
          });
          break;
        }

        // Per-item low-space guard: recheck immediately before this copy.
        const itemFree = this.freeSpaceProvider();
        if (itemFree < item.size + LOW_SPACE_SLACK_BYTES) {
          job.error = 'LOW_SPACE: insufficient space for the next item; batch stopped safely.';
          this._saveJob(job, {
            stateOverride: 'low_space',
            errorOverride: job.error,
            lockOwner: lock.owner,
          });
          break;
        }

        try {
          this._copyItem(job, item, lock.owner);
        } catch (error) {
          if (error instanceof LockLostError) throw error;
          if (error instanceof LowSpaceError) {
            job.error = `LOW_SPACE: ${error.message}`;
            this._saveJob(job, {
              stateOverride: 'low_space',
              errorOverride: job.error,
              lockOwner: lock.owner,
            });
            break;
          }
          this._saveJob(job, {
            stateOverride: 'failed',
            errorOverride: `Copy failed for ${item.srcRel}: ${error.message}`,
            lockOwner: lock.owner,
          });
          throw new Error(`Migration copy failed: ${error.message}`);
        }

        copied += item.size;
        manifest.progress.bytesCopied = (manifest.progress.bytesCopied || 0) + item.size;
        this._writeItemManifest(job, lock.owner);
        this._saveJob(job, { progressOverride: manifest.progress.bytesCopied, lockOwner: lock.owner });
      }

      const pending = manifest.items.filter(e => e.state === 'pending').length;

      // Persist any skipped/transitioned items (changed/missing/conflict/unsafe).
      if (skipped > 0) this._writeItemManifest(job, lock.owner);
      if (pending === 0 && job.state === 'copying') {
        this._saveJob(job, { stateOverride: 'verifying', lockOwner: lock.owner });
      }

      return {
        jobId: job.id,
        state: job.state,
        copiedBytes: copied,
        skipped,
        pending,
        freeBytes,
        busy: false,
      };
    } finally {
      this._releaseJobLock(job.id, lock.owner);
    }
  }

  /**
   * Verify every staged item against its recorded hash.
   */
  verifyStaged() {
    this._assertNotBlocked();
    const job = this._currentJob(['verifying', 'cutover_ready', 'copying', 'low_space']);
    const manifest = job.manifest;
    const lock = this._acquireJobLock(job.id);
    if (!lock.acquired) {
      return { jobId: job.id, state: job.state, busy: true, lockOwner: lock.owner };
    }
    try {
      if (job.state === 'low_space') {
        this._saveJob(job, { stateOverride: 'copying', errorOverride: null, lockOwner: lock.owner });
      }
      for (const item of manifest.items) {
        if (item.state === 'dest_identical') continue;
        if (item.state !== 'staged') continue;
        this._checkpoint(job.id, lock.owner);
        const stagedPath = this._stagedPath(job.id, item.dstRel);
        const stat = safeLstat(stagedPath);
        if (stat.missing) {
          this._saveJob(job, {
            stateOverride: 'failed',
            errorOverride: `Verification failed: staged copy missing for ${item.srcRel}`,
            lockOwner: lock.owner,
          });
          throw new Error(`Verification failed: staged copy missing for ${item.srcRel}`);
        }
        if (stat.info.isSymbolicLink() || !stat.info.isFile()) {
          this._saveJob(job, {
            stateOverride: 'failed',
            errorOverride: `Verification failed: staged copy unsafe for ${item.srcRel}`,
            lockOwner: lock.owner,
          });
          throw new Error(`Verification failed: staged copy unsafe for ${item.srcRel}`);
        }
        const hash = this._hashFile(stagedPath);
        if (hash !== item.sha256) {
          this._saveJob(job, {
            stateOverride: 'failed',
            errorOverride: `Verification failed: hash mismatch for ${item.srcRel}`,
            lockOwner: lock.owner,
          });
          throw new Error(`Verification failed: hash mismatch for ${item.srcRel} (${hash} != ${item.sha256})`);
        }
      }

      this._saveJob(job, { stateOverride: 'cutover_ready', lockOwner: lock.owner });
      return { jobId: job.id, state: 'cutover_ready', verified: manifest.items.length };
    } finally {
      this._releaseJobLock(job.id, lock.owner);
    }
  }

  _invokeHook(name, ...args) {
    if (typeof this.hooks[name] === 'function') {
      this.hooks[name](...args);
    }
  }

  _applyItem(job, item) {
    const dstPath = path.join(this.activeRoot, item.dstRel);
    ownership.ensureUserSubtree(this.activeRoot, item.user, { lockRoots: true });
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });

    if (item.state === 'staged') {
      const stagedPath = this._stagedPath(job.id, item.dstRel);
      // Pre-check destination again (never overwrite unexpected data).
      const dest = this._destState(item);
      if (dest.kind === 'conflict') {
        item.state = 'conflict';
        item.reason = dest.reason;
        return;
      }
      if (dest.kind === 'error') {
        item.state = 'conflict';
        item.reason = `Destination check failed: ${dest.error.message}`;
        return;
      }
      if (dest.kind === 'absent') {
        this._invokeHook('beforePublish', job.id, item);
        try {
          // No-replace publish: hard-link the staged file into place; EEXIST
          // means an unrelated destination appeared since the pre-check and
          // must not be replaced. The staged name is removed only after a
          // successful publication (interruption leaves both names linked and
          // is recovered on resume via the identical-destination path).
          fs.linkSync(stagedPath, dstPath);
          fs.unlinkSync(stagedPath);
        } catch (error) {
          if (error.code === 'EEXIST') {
            item.state = 'conflict';
            item.reason = 'Destination appeared during cutover; not replaced.';
            return;
          }
          if (error.code === 'EXDEV' || error.code === 'EPERM' || error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP') {
            throw new Error(`Cutover publication unsupported for ${item.srcRel}: ${error.message}`);
          }
          throw error;
        }
        this._invokeHook('afterDestRename', job.id, item);
      } else if (dest.kind === 'identical') {
        // A previous attempt already published this item; drop any leftover
        // staged hard link.
        try { fs.unlinkSync(stagedPath); } catch {}
      }
      item.state = 'applied';
    }

    // Update DB mapping and bind inode.
    this.db.prepare('UPDATE files SET storage_root=\'subtree\' WHERE id=?').run(item.id);
    this._invokeHook('afterDbUpdate', job.id, item);
    const stat = fs.statSync(dstPath);
    this.inodes.bindFileInode(stat.dev, stat.ino, item.id);
    this._invokeHook('afterBind', job.id, item);
    item.prev = item.prev || { folder: item.folder, storageRoot: 'legacy' };
    this.audit.record(null, {
      action: 'storage.migration.apply',
      targetType: 'file',
      targetId: String(item.id),
      result: 'success',
      actorLabel: SYSTEM_ACTOR,
    });
  }

  /**
   * Atomic per-file cutover. Survives crashes: resumed jobs re-check each
   * destination before applying (idempotent).
   */
  cutover() {
    this._assertNotBlocked();
    let job = this._currentJob(['cutover_ready', 'cutover', 'done']);
    if (job.state === 'done') {
      return { jobId: job.id, state: 'done', alreadyDone: true, applied: job.manifest.items.filter(e => e.state === 'applied').length };
    }
    const lock = this._acquireJobLock(job.id);
    if (!lock.acquired) {
      return { jobId: job.id, state: job.state, busy: true, lockOwner: lock.owner };
    }
    try {
      const manifest = job.manifest;

      for (const item of manifest.items) {
        if (item.state !== 'staged' && item.state !== 'dest_identical') continue;

        this._checkpoint(job.id, lock.owner);

        try {
          this._applyItem(job, item);
        } catch (error) {
          if (error instanceof LockLostError) throw error;
          this._saveJob(job, {
            stateOverride: 'cutover',
            errorOverride: `Cutover interrupted at ${item.srcRel}: ${error.message}`,
            lockOwner: lock.owner,
          });
          throw new Error(`Cutover interrupted: ${error.message}`);
        }
        this._writeItemManifest(job, lock.owner);

        // Progress is approximate; manifest is authoritative.
        this._saveJob(job, { progressOverride: manifest.progress.bytesCopied || 0, lockOwner: lock.owner });
      }

      const notApplied = manifest.items.filter(e =>
        e.state === 'staged' || e.state === 'dest_identical' || e.state === 'conflict'
      ).length;
      if (notApplied > 0) {
        this._saveJob(job, {
          stateOverride: 'failed',
          errorOverride: 'Cutover finished with unapplied items.',
          lockOwner: lock.owner,
        });
        throw new Error('Cutover finished with unapplied items.');
      }

      // Post-cutover consistency: merged subtree rows must resolve.
      const migratedIds = manifest.items.filter(e => e.state === 'applied').map(e => e.id);
      for (const id of migratedIds) {
        const row = this.db.prepare('SELECT stored_name,size,storage_root,user_id,folder FROM files WHERE id=?').get(id);
        assert.ok(row, `migrated row ${id} missing`);
        assert.equal(row.storage_root, 'subtree', `row ${id} storage_root`);
        const rel = ownership.relPathForRow(row, 'active');
        const target = path.join(this.activeRoot, rel);
        const stat = safeLstat(target);
        assert.ok(!stat.missing, `dest missing for row ${id}`);
        assert.equal(stat.info.size, Number(row.size), `size mismatch for row ${id}`);
      }

      this._cleanupJobStaging(job, { onlyWhenDone: false });
      this._saveJob(job, { stateOverride: 'done', errorOverride: null, lockOwner: lock.owner });
      return { jobId: job.id, state: 'done', applied: migratedIds.length };
    } finally {
      this._releaseJobLock(job.id, lock.owner);
    }
  }

  /**
   * Remove a validated, engine-owned job staging directory. Never follows
   * symlinks (removeTreeSafe). Only callable for jobs whose staged data is no
   * longer needed (done + final consistency passed).
   */
  _validateJobStagingPath(jobId) {
    const jobDir = path.join(this.stagingRoot, jobId);
    const realStaging = fs.realpathSync(this.stagingRoot);
    let realJob;
    try {
      realJob = fs.realpathSync(jobDir);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (realJob !== realStaging && !realJob.startsWith(realStaging + path.sep)) {
      throw new Error('Job staging path escapes the staging root');
    }
    return jobDir;
  }

  _cleanupJobStaging(job, { onlyWhenDone = true } = {}) {
    if (onlyWhenDone && job.state !== 'done') return;
    const jobDir = this._validateJobStagingPath(job.id);
    if (!jobDir) return;
    const first = safeLstat(jobDir);
    if (first.missing) return;
    if (!first.ok || first.info.isSymbolicLink() || !first.info.isDirectory()) {
      throw new Error('Job staging path is unsafe; refusing to clean');
    }
    // Revalidate immediately before removal: the directory must still be the
    // same (device, inode) real directory we validated, not a substituted
    // symlink or swapped directory.
    const second = safeLstat(jobDir);
    if (second.missing || !second.ok || second.info.isSymbolicLink() || !second.info.isDirectory()
        || second.info.dev !== first.info.dev || second.info.ino !== first.info.ino) {
      throw new Error('Job staging directory changed during cleanup validation; refusing to clean');
    }
    removeTreeSafe(jobDir);
  }

  /**
   * Bounded retention for completed migration-job manifests. Never prunes
   * active, failed, conflicted, or rollback-recoverable jobs.
   * @param {object} options
   * @param {number} [options.keep]  number of most-recent completed jobs kept
   * @returns {{pruned:number,kept:number}}
   */
  retainCompletedJobs({ keep = 20, graceMs = 0, protectNewest = true } = {}) {
    this._assertNotBlocked();
    if (!Number.isSafeInteger(keep) || keep < 0) throw new RangeError('keep must be a non-negative integer');
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw new RangeError('graceMs must be a non-negative integer');
    const rows = this.db.prepare(`
      SELECT id, created_at FROM migration_jobs WHERE state='done' ORDER BY created_at DESC
    `).all();
    let toPrune = rows.slice(keep);
    if (protectNewest && rows.length > 0) {
      // The most recent completed job is protected from automatic pruning so
      // its rollback history remains available until an operator decides.
      toPrune = toPrune.filter((row) => row.id !== rows[0].id);
    }
    if (graceMs > 0) {
      const now = this.now();
      toPrune = toPrune.filter((row) => now - Date.parse(row.created_at) >= graceMs);
    }
    let pruned = 0;
    for (const row of toPrune) {
      // Never race a worker operating on the same job: only prune when the
      // job lock can be acquired (no active worker owns it).
      const lock = this._acquireJobLock(row.id);
      if (!lock.acquired) continue;
      try {
        const job = this._loadJob(row.id);
        if (job) {
          try { this._cleanupJobStaging(job); } catch {}
        }
        this.db.prepare('DELETE FROM migration_jobs WHERE id=? AND state=\'done\'').run(row.id);
        pruned += 1;
      } finally {
        this._releaseJobLock(row.id, lock.owner);
      }
    }
    return { pruned, kept: Math.max(0, rows.length - pruned) };
  }

  /**
   * Idempotent rollback: move applied destinations back to staging and restore
   * legacy rows. Never touches legacy originals. Safe to call repeatedly.
   * A destination is only ever moved after it is proven to be the regular file
   * this engine migrated (SHA-256 matches the manifest). Anything else is left
   * in place and recorded as `rollback_conflict`.
   */
  rollback() {
    this._assertNotBlocked();
    const job = this._currentJob(['cutover_ready', 'cutover', 'done', 'failed', 'rolled_back']);
    if (job.state === 'rolled_back') {
      const conflicts = job.manifest.items.filter((item) => item.state === 'rollback_conflict').length;
      return { jobId: job.id, state: 'rolled_back', applied: 0, conflicts };
    }
    const lock = this._acquireJobLock(job.id);
    if (!lock.acquired) {
      return { jobId: job.id, state: job.state, busy: true, lockOwner: lock.owner };
    }
    try {
      const manifest = job.manifest;
      let rolled = 0;
      let conflicts = 0;

      for (const item of manifest.items) {
        if (item.state === 'rollback_conflict') {
          conflicts += 1;
          continue;
        }
        if (item.state !== 'applied') continue;
        this._checkpoint(job.id, lock.owner);
        const dstPath = path.join(this.activeRoot, item.dstRel);
        const stagedPath = this._stagedPath(job.id, item.dstRel);
        const stat = safeLstat(dstPath);
        // True when a previous attempt already moved the destination into
        // staging (crash between move and row restore).
        let alreadyStaged = false;

        if (stat.missing) {
          // A previous attempt may have already moved the destination into
          // staging before crashing. If the staged copy matches the manifest
          // hash, finish the rollback instead of reporting a conflict.
          const stStat = safeLstat(stagedPath);
          if (stStat.ok && !stStat.info.isSymbolicLink() && stStat.info.isFile()) {
            try {
              if (item.sha256 !== null && this._hashFile(stagedPath) === item.sha256) {
                alreadyStaged = true;
              }
            } catch {}
          }
          if (!alreadyStaged) {
            item.state = 'rollback_conflict';
            item.reason = 'Destination is missing; nothing to roll back, row left as-is pending operator review.';
            conflicts += 1;
            this._writeItemManifest(job, lock.owner);
            continue;
          }
        }
        if (!stat.missing && (!stat.ok || stat.info.isSymbolicLink() || !stat.info.isFile())) {
          item.state = 'rollback_conflict';
          item.reason = 'Destination is not the regular file this engine migrated; refusing to relocate it.';
          conflicts += 1;
          this._writeItemManifest(job, lock.owner);
          continue;
        }

        if (!alreadyStaged) {
          // Prove identity before moving: hash must equal the manifest hash.
          let hash;
          try {
            hash = this._hashFile(dstPath);
          } catch (error) {
            item.state = 'rollback_conflict';
            item.reason = `Destination could not be hashed: ${error.message}`;
            conflicts += 1;
            this._writeItemManifest(job, lock.owner);
            continue;
          }
          if (item.sha256 === null || hash !== item.sha256) {
            item.state = 'rollback_conflict';
            item.reason = 'Destination content differs from the migrated file (hash mismatch); refusing to relocate it.';
            conflicts += 1;
            this._writeItemManifest(job, lock.owner);
            continue;
          }
        }

        try {
          fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
          if (!alreadyStaged) {
            try {
              fs.renameSync(dstPath, stagedPath);
            } catch (error) {
              fs.copyFileSync(dstPath, stagedPath);
              fs.unlinkSync(dstPath);
            }
          }
          this._invokeHook('afterRollbackMove', job.id, item);
          this.db.prepare('UPDATE files SET storage_root=\'legacy\' WHERE id=?').run(item.id);
          this._invokeHook('afterRollbackRow', job.id, item);
          const ino = this.inodes.getInodeByFileId(item.id);
          if (ino) this.inodes.unbindFileInode(ino.dev, ino.ino, item.id);
          item.state = 'rolled_back';
          this.audit.record(null, {
            action: 'storage.migration.rollback',
            targetType: 'file',
            targetId: String(item.id),
            result: 'success',
            actorLabel: SYSTEM_ACTOR,
          });
          rolled += 1;
          this._writeItemManifest(job, lock.owner);
        } catch (error) {
          if (error instanceof LockLostError) throw error;
          this._saveJob(job, {
            errorOverride: `Rollback interrupted at ${item.srcRel}: ${error.message}`,
            lockOwner: lock.owner,
          });
          throw new Error(`Rollback interrupted: ${error.message}`);
        }
      }

      const message = conflicts > 0
        ? `Rollback completed with ${conflicts} conflict(s); conflicting destinations left untouched.`
        : null;
      this._saveJob(job, { stateOverride: 'rolled_back', errorOverride: message, lockOwner: lock.owner });
      return { jobId: job.id, state: 'rolled_back', applied: rolled, conflicts };
    } finally {
      this._releaseJobLock(job.id, lock.owner);
    }
  }

  resume(call = 'copyNextBatch') {
    this._assertNotBlocked();
    const job = this._currentJob();
    switch (job.state) {
      case 'copying':
        return call === 'verifyStaged' ? this.verifyStaged() : this.copyNextBatch();
      case 'low_space':
        return this.copyNextBatch();
      case 'verifying':
        return this.verifyStaged();
      case 'cutover_ready':
      case 'cutover':
        if (call === 'rollback') return this.rollback();
        return this.cutover();
      case 'done':
        throw new Error('Migration is already complete.');
      case 'rolled_back':
        return { jobId: job.id, state: 'rolled_back', note: 'Job already rolled back.' };
      case 'failed':
        throw new Error(`Migration job failed: ${job.error}`);
      case 'inventory':
        return { jobId: job.id, state: 'inventory', note: 'Inventory in progress; call startInventory again or copyNextBatch.' };
      default:
        throw new Error(`Unknown job state: ${job.state}`);
    }
  }

  status() {
    const job = this._loadJob(
      this.db.prepare('SELECT id FROM migration_jobs ORDER BY created_at DESC LIMIT 1').get()?.id
    );
    if (!job) return { exists: false, recoveryBlocked: this.recoveryBlocked };
    return {
      exists: true,
      id: job.id,
      state: job.state,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      progress: job.progress,
      total: job.total,
      error: job.error,
      counts: job.manifest.counts,
      lockOwner: job.lockOwner,
      lockTakenAt: job.lockTakenAt,
      recoveryBlocked: this.recoveryBlocked,
    };
  }

  fullReport() {
    const status = this.status();
    if (!status.exists) return null;
    const job = this._loadJob(status.id);
    return {
      ...status,
      items: job.manifest.items.map(({ srcRel, dstRel, user, size, state, reason, sha256, id }) => ({
        fileId: id, user, srcRel, dstRel, size, state, reason,
        sha256: sha256 ? sha256.slice(0, 16) + '…' : null,
      })),
      orphans: job.manifest.orphans,
      emptyDirs: job.manifest.emptyDirs,
    };
  }
}

/**
 * Read-only admin status API (no start/stop/execute endpoints).
 */
function recentJobSummary(db) {
  const row = db.prepare('SELECT * FROM migration_jobs ORDER BY created_at DESC LIMIT 1').get();
  if (!row) return null;
  let manifest = null;
  try { manifest = JSON.parse(row.manifest); } catch {}
  return {
    id: row.id,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    progress: Number(row.progress),
    total: Number(row.total),
    error: row.error,
    counts: manifest && manifest.counts ? manifest.counts : null,
  };
}

/**
 * Read-only admin status API (no start/stop/execute endpoints).
 */
function mountMigrationStatusApi({ app, admin, db }) {
  app.get('/api/admin/storage/migration/status', admin, (req, res) => {
    try {
      const latest = recentJobSummary(db);
      res.json({
        supported: true,
        running: !!latest && latest.state !== 'done' && latest.state !== 'rolled_back',
        latest,
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });
  app.get('/api/v1/admin/storage/migration/status', admin, (req, res) => {
    try {
      const latest = recentJobSummary(db);
      res.json({ data: {
        supported: true,
        running: !!latest && latest.state !== 'done' && latest.state !== 'rolled_back',
        latest,
      } });
    } catch (error) {
      res.status(500).json({ data: { error: error.message } });
    }
  });
}

module.exports = {
  DataMigrationEngine,
  mountMigrationStatusApi,
  STAGING_DIR_NAME,
  JOB_STATES,
  LowSpaceError,
  LockLostError,
  LOCK_TTL_MS,
  RECOVERY_BLOCKED_CODE,
  probeDeviceId,
  sameDevice,
};
