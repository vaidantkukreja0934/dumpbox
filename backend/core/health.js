'use strict';

const fs = require('node:fs');
const { verifyMigrationState } = require('./migrations');

function storageRootReady(root) {
  try {
    const info = fs.lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const canonical = fs.realpathSync(root);
    fs.accessSync(canonical, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function createHealthProbe({ db, storageRoots, expectedSchemaVersion }) {
  if (!db || !Array.isArray(storageRoots) || !storageRoots.length ||
      !Number.isSafeInteger(expectedSchemaVersion) || expectedSchemaVersion < 1) {
    throw new TypeError('Health probe dependencies are invalid');
  }

  function live() {
    return { status: 'ok' };
  }

  function ready() {
    let database = false;
    let schema = false;
    try {
      if (db.open === false || Number(db.prepare('SELECT 1 AS healthy').get()?.healthy) !== 1) {
        throw new Error('Database is unavailable');
      }
      database = true;
    } catch {
      return { status: 'not_ready', checks: { database: false, schema: false, storage: storageRoots.every(storageRootReady) } };
    }
    // Full foreign_key_check runs during migration/startup; readiness keeps
    // this probe bounded while still checking FK enforcement and ledger hashes.
    try { schema = verifyMigrationState(db, undefined, { checkForeignKeys: false }) === expectedSchemaVersion; }
    catch { schema = false; }
    const storage = storageRoots.every(storageRootReady);
    const ready = database && schema && storage;
    return {
      status: ready ? 'ok' : 'not_ready',
      checks: { database, schema, storage }
    };
  }

  return Object.freeze({ live, ready });
}

function mountHealthRoutes({ app, db, storageRoots, expectedSchemaVersion }) {
  const probe = createHealthProbe({ db, storageRoots, expectedSchemaVersion });
  app.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store').json(probe.live());
  });
  app.get('/readyz', (_req, res) => {
    const result = probe.ready();
    res.set('Cache-Control', 'no-store');
    if (result.status !== 'ok') return res.status(503).json(result);
    return res.json(result);
  });
  return probe;
}

module.exports = { createHealthProbe, mountHealthRoutes };
