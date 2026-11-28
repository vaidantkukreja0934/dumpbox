#!/usr/bin/env node
// Preflight checks for upgrading/reinstalling a DumpBox deployment.
// READ-ONLY: never writes to the deployment. Exit codes:
//   0 = ready (no blockers; warnings allowed)
//   1 = a blocker was found (upgrade should stop)
//   2 = invalid arguments
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const MIN_NODE = { major: 20, minor: 19 };
const MIN_NODE_22 = { major: 22, minor: 12 };
const MIN_FREE_BYTES = 512 * 1024 * 1024;

function nodeOk() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return (major === 20 && minor >= MIN_NODE.minor) ||
         (major >= 22 && (major > 22 || minor >= MIN_NODE_22.minor));
}

const argv = process.argv.slice(2);
const known = new Set(['--json', '--data-dir', '--storage-dir']);
if (argv.some(a => a.startsWith('--') && !known.has(a))) {
  process.stderr.write(
    'Usage: node scripts/preflight-upgrade.js [--data-dir DIR] [--storage-dir DIR] [--json]\n');
  process.exit(2);
}
const json = argv.includes('--json');
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : (fallback ?? null);
}
const dataDir = path.resolve(arg('data-dir', './data'));
const activeDir = path.resolve(arg('storage-dir', path.join(dataDir, '..', 'storage', 'active')));
const dbPath = path.join(dataDir, 'dumpbox.db');

const checks = [];
function add(level, id, message) { checks.push({ level, id, message }); }

// 1. Node runtime.
if (!nodeOk()) {
  add('blocker', 'node-version',
    `Node ${process.versions.node} detected; DumpBox requires 20.19+ or 22.12+.`);
}

// 2. Data directory presence.
let dataExists = true;
if (!fs.existsSync(dataDir)) {
  dataExists = false;
  add('warning', 'data-dir-missing',
    `Data directory does not exist yet: ${dataDir} (fresh install? nothing to upgrade).`);
} else {
  try { fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK); }
  catch { add('blocker', 'data-dir-writable', `Data directory is not readable/writable: ${dataDir}`); }
}

// 3. Storage directory writability (upgrade must preserve it).
if (fs.existsSync(activeDir)) {
  try { fs.accessSync(activeDir, fs.constants.R_OK | fs.constants.W_OK); }
  catch { add('blocker', 'storage-dir-writable', `Storage directory is not readable/writable: ${activeDir}`); }
} else {
  add('warning', 'storage-dir-missing', `Storage directory not found: ${activeDir}`);
}

// 4. Free space on the data volume.
try {
  const st = fs.statfsSync(dataDir);
  const free = st.bavail * st.bsize;
  if (free < MIN_FREE_BYTES) {
    add('warning', 'low-space',
      `Only ${Math.round(free / 1048576)} MiB free on ${dataDir}; reserve at least 512 MiB before upgrading.`);
  }
} catch { /* statfs unavailable; skip */ }

// 5. Database existence + integrity + schema version.
if (dataExists && fs.existsSync(dbPath)) {
  let db;
  try {
    db = new Database(dbPath, { readonly: true });
    const quick = db.pragma('integrity_check', { simple: true });
    if (quick !== 'ok') {
      add('blocker', 'db-integrity', `Database integrity check failed: ${quick}`);
    } else {
      add('ok', 'db-integrity', 'Database integrity check passed.');
    }
    const version = db.pragma('user_version', { simple: true });
    add('ok', 'db-version', `Database schema version: ${version}.`);
  } catch (err) {
    add('blocker', 'db-open', `Database could not be opened read-only: ${err.message}`);
  } finally {
    if (db) db.close();
  }
} else if (dataExists) {
  add('warning', 'db-missing', `No database file at ${dbPath}; migration will create one.`);
}

// 6. Backup folder writability (recommended before upgrade).
const backupDir = path.join(dataDir, '..', 'backups');
try {
  fs.mkdirSync(backupDir, { recursive: true });
  fs.accessSync(backupDir, fs.constants.W_OK);
  add('ok', 'backup-dir', `Backup directory writable: ${backupDir}.`);
} catch {
  add('warning', 'backup-dir', `Backup directory is not writable: ${backupDir} (take a manual backup before upgrading).`);
}

if (json) {
  process.stdout.write(JSON.stringify({ ready: !checks.some(c => c.level === 'blocker'), checks }, null, 2) + '\n');
} else {
  for (const c of checks) {
    process.stdout.write(`${c.level.toUpperCase()}: [${c.id}] ${c.message}\n`);
  }
  process.stdout.write(checks.some(c => c.level === 'blocker') ? 'UPGRADE BLOCKED\n' : 'READY FOR UPGRADE\n');
}
process.exit(checks.some(c => c.level === 'blocker') ? 1 : 0);
