'use strict';

function configureConnection(db, { requireWal = true } = {}) {
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  const journalMode = String(db.pragma('journal_mode = WAL', { simple: true })).toLowerCase();
  if (requireWal && journalMode !== 'wal') {
    throw new Error(`SQLite WAL mode is required; got ${journalMode}`);
  }
  db.pragma('synchronous = FULL');
  db.pragma('wal_autocheckpoint = 1000');
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  const busyTimeoutMs = db.pragma('busy_timeout', { simple: true });
  const synchronous = db.pragma('synchronous', { simple: true });
  const walAutoCheckpoint = db.pragma('wal_autocheckpoint', { simple: true });
  if (foreignKeys !== 1 || busyTimeoutMs !== 5000 || synchronous !== 2 || walAutoCheckpoint !== 1000) {
    throw new Error('SQLite connection configuration could not be verified');
  }
  return { journalMode, busyTimeoutMs, synchronous: 'FULL', walAutoCheckpointPages: walAutoCheckpoint, foreignKeys: true };
}

module.exports = { configureConnection };
