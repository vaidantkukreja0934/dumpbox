'use strict';

const Database = require('better-sqlite3');
const { configureConnection } = require('./sqlite-config');
const { assertSupportedVersion, runMigrations } = require('./migrations');

function validateAndMigrateRestoredDatabase(databasePath, { backupDir } = {}) {
  const db = new Database(databasePath, { fileMustExist: true });
  try {
    configureConnection(db);
    assertSupportedVersion(db);
    const migration = runMigrations(db, undefined, { backupDir });
    const integrity = db.pragma('quick_check').every(row => Object.values(row)[0] === 'ok');
    const violations = db.pragma('foreign_key_check');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    if (!integrity || violations.length || !tables.has('users') || !tables.has('files')) {
      throw new Error('Backup file catalog failed its post-migration integrity check.');
    }
    const activeAdmins = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='ADMIN' AND enabled=1").get().count;
    if (activeAdmins < 1) throw new Error('Backup must contain at least one active administrator account.');
    const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)')[0];
    if (!checkpoint || checkpoint.busy !== 0) throw new Error('Restored database WAL could not be checkpointed safely.');
    return { version: migration.version, integrity: 'ok', foreignKeys: 'ok', activeAdmins };
  } finally {
    db.close();
  }
}

module.exports = { validateAndMigrateRestoredDatabase };
