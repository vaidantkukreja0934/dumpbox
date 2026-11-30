'use strict';

const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '../..');
const DATA = require('./host-adapter').getHostPort().paths.data;
const startupStorageCheck = require('./startup-storage-check');
const startupState = startupStorageCheck.checkStartupStorage();

const VERSION = '1.0.0';
const DUMP_FOLDER = '@dump';
const db = new Database(path.join(DATA, 'dumpbox.db'));
require('./sqlite-config').configureConnection(db);

const { assertSupportedVersion, runMigrations } = require('./migrations');
assertSupportedVersion(db);
runMigrations(db, undefined, { backupDir: path.join(DATA, 'migration-backups') });
startupStorageCheck.completeStartupStorageCheck(startupState);

function cleanFolderPath(value) {
  let p = String(value || '').trim().replace(/\\/g, '/');
  p = p.replace(/^\/+|\/+$/g, '');

  if (!p || p === 'All Files') return '';
  if (p === DUMP_FOLDER) return DUMP_FOLDER;

  const parts = p.split('/').filter(Boolean);
  if (parts.some(x => x === '.' || x === '..' || /[\x00-\x1f\x7f]/.test(x))) {
    throw Object.assign(new Error('Invalid folder path'), { status: 400, code: 'INVALID_FOLDER_PATH' });
  }
  if (parts.some(x => x.length > 255)) {
    throw Object.assign(new Error('Folder name too long'), { status: 400, code: 'INVALID_FOLDER_PATH' });
  }
  return parts.join('/');
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, character => `\\${character}`);
}

function folderNameFromPath(p) {
  const parts = cleanFolderPath(p).split('/');
  return parts[parts.length - 1] || '';
}

function folderParent(p) {
  const parts = cleanFolderPath(p).split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

function ensureFolderTree(folderPath, userId) {
  return ensureFolderTreeForUser(folderPath, userId);
}

function inDumpTree(p) {
  return p === DUMP_FOLDER || String(p || '').startsWith(DUMP_FOLDER + '/');
}

function folderExists(folderPath, userId) {
  return folderExistsForUser(folderPath, userId);
}

function ensureFolderTreeForUser(folderPath, userId) {
  if (!Number.isInteger(Number(userId)) || Number(userId) < 1) {
    throw new Error('Valid user ID required for folder ownership');
  }

  const p = cleanFolderPath(folderPath);
  if (!p || p === DUMP_FOLDER) return;

  const parts = p.split('/');
  let cur = '';
  const now = new Date().toISOString();
  for (const part of parts) {
    cur = cur ? cur + '/' + part : part;
    const exists = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get(cur, Number(userId));
    if (!exists) {
      db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)')
        .run(part, cur, now, Number(userId));
    }
  }
}

function folderExistsForUser(folderPath, userId) {
  if (!Number.isInteger(Number(userId)) || Number(userId) < 1) return false;
  const p = cleanFolderPath(folderPath);
  if (!p || p === DUMP_FOLDER) return true;
  return !!db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get(p, Number(userId));
}

function uniqueStoredName(original) {
  return Date.now() + '-' + Math.random().toString(36).slice(2) + '-' + crypto.randomBytes(5).toString('hex') + path.extname(original);
}

function isReservedTopLabel(value) {
  const first = String(value || '').replace(/^\/+|\/+$/g, '').split('/')[0];
  return first === 'DUMP' || first === 'FILES';
}

module.exports = {
  db,
  ROOT,
  DATA,
  VERSION,
  DUMP_FOLDER,
  cleanFolderPath,
  isReservedTopLabel,
  escapeLike,
  folderNameFromPath,
  folderParent,
  ensureFolderTree,
  inDumpTree,
  folderExists,
  ensureFolderTreeForUser,
  folderExistsForUser,
  uniqueStoredName
};
