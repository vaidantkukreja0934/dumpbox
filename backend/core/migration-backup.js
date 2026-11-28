'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

function quoteSql(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sha256File(filename) {
  const digest = crypto.createHash('sha256');
  const fd = fs.openSync(filename, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, bytes));
  } finally {
    fs.closeSync(fd);
  }
  return digest.digest('hex');
}

function syncFile(filename) {
  const fd = fs.openSync(filename, 'r+');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function createMigrationBackup(db, backupDir, targetVersion) {
  const fromVersion = db.pragma('user_version', { simple: true });
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const suffix = crypto.randomBytes(5).toString('hex');
  const filename = `dumpbox-schema-v${fromVersion}-to-v${targetVersion}-${stamp}-${suffix}.db`;
  const destination = path.join(backupDir, filename);
  const manifestPath = `${destination}.json`;
  let manifestFd;
  try {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(backupDir, 0o700);
    db.exec(`VACUUM INTO ${quoteSql(destination)}`);
    fs.chmodSync(destination, 0o600);
    syncFile(destination);
    const checksum = sha256File(destination);
    const copy = new Database(destination, { readonly: true, fileMustExist: true });
    let integrity;
    let counts = {};
    try {
      integrity = copy.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new Error(`Migration backup integrity check failed: ${integrity}`);
      for (const table of ['users', 'files', 'folders']) {
        if (copy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
          counts[table] = copy.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
        }
      }
    } finally {
      copy.close();
    }
    const manifest = {
      format: 1,
      createdAt: new Date().toISOString(),
      fromVersion,
      targetVersion,
      database: filename,
      sha256: checksum,
      integrity,
      counts
    };
    manifestFd = fs.openSync(manifestPath, 'wx', 0o600);
    fs.writeFileSync(manifestFd, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.fsyncSync(manifestFd);
    fs.closeSync(manifestFd);
    manifestFd = undefined;
    syncDirectory(backupDir);
    return { filename: destination, manifest: manifestPath, sha256: checksum };
  } catch (error) {
    if (manifestFd !== undefined) { try { fs.closeSync(manifestFd); } catch {} }
    try { fs.unlinkSync(destination); } catch {}
    try { fs.unlinkSync(manifestPath); } catch {}
    try { syncDirectory(backupDir); } catch {}
    throw new Error(`Refusing schema migration because its pre-migration backup failed: ${error.message}`, { cause: error });
  }
}

module.exports = { createMigrationBackup };
