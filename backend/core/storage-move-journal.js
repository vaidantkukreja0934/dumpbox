'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE_NAME = 'storage-move-journal.json';

function validateOperation(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) throw new Error('Storage move journal operation is invalid');
  if (typeof op.id !== 'string' || !/^[a-f0-9]{24}$/.test(op.id) ||
      !['preparing', 'copying', 'publishing', 'ready-to-restart', 'failed', 'interrupted'].includes(op.state) ||
      typeof op.source !== 'string' || !path.isAbsolute(op.source) ||
      typeof op.destination !== 'string' || !path.isAbsolute(op.destination) ||
      !Number.isFinite(op.progress) || op.progress < 0 || op.progress > 100 ||
      !Number.isSafeInteger(op.copiedBytes) || op.copiedBytes < 0 ||
      !Number.isSafeInteger(op.totalBytes) || op.totalBytes < 0) {
    throw new Error('Storage move journal operation is invalid');
  }
  for (const field of ['stagingPath']) {
    if (op[field] !== undefined && (typeof op[field] !== 'string' || !path.isAbsolute(op[field]))) {
      throw new Error(`Storage move journal ${field} is invalid`);
    }
  }
  for (const field of ['stagingDev', 'stagingIno', 'reservationDev', 'reservationIno']) {
    if (op[field] !== undefined && (!Number.isSafeInteger(op[field]) || op[field] < 0)) {
      throw new Error(`Storage move journal ${field} is invalid`);
    }
  }
  if (op.publicationPending !== undefined && typeof op.publicationPending !== 'boolean') {
    throw new Error('Storage move journal publicationPending is invalid');
  }
  return op;
}

function validateJournal(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.history || [])) {
    throw new Error('Storage move journal has an unsupported or invalid format');
  }
  validateOperation(value.operation);
  for (const operation of value.history || []) validateOperation(operation);
  return value;
}

function createStorageMoveJournal(dataDir) {
  const directory = path.resolve(dataDir);
  const file = path.join(directory, FILE_NAME);
  let previousOperation = null;
  let previousHistory = [];
  function write(operation) {
    validateOperation(operation);
    if (previousOperation && previousOperation.id !== operation.id) {
      previousHistory = [...previousHistory, previousOperation].slice(-20);
    }
    const value = validateJournal({ version: 1, operation, history: previousHistory });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd;
    let dirFd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, file);
      dirFd = fs.openSync(directory, fs.constants.O_RDONLY);
      fs.fsyncSync(dirFd);
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    } finally {
      if (dirFd !== undefined) fs.closeSync(dirFd);
    }
    previousOperation = value.operation;
    return value.operation;
  }

  function read() {
    let info;
    try { info = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!info.isFile() || info.isSymbolicLink() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
      throw new Error('Storage move journal is not a private regular file');
    }
    const value = validateJournal(JSON.parse(fs.readFileSync(file, 'utf8')));
    previousOperation = value.operation;
    previousHistory = value.history || [];
    return previousOperation;
  }

  function history() {
    if (!previousOperation) read();
    return previousHistory.map(operation => ({ ...operation }));
  }

  return { file, read, write, history };
}

function recoverAfterRestart(operation, settings, fileSystem = fs) {
  if (!operation || (!['preparing', 'copying', 'publishing'].includes(operation.state) &&
      !(operation.state === 'interrupted' && operation.publicationPending === true))) return operation;
  let published = false;
  if ((operation.state === 'publishing' || operation.publicationPending === true) &&
      Number.isSafeInteger(operation.stagingDev) && Number.isSafeInteger(operation.stagingIno)) {
    try {
      const info = fileSystem.lstatSync(operation.destination);
      published = info.isDirectory() && !info.isSymbolicLink() &&
        info.dev === operation.stagingDev && info.ino === operation.stagingIno;
    } catch {}
  }
  if (published) {
    try {
      if (settings.getStoragePath() !== path.resolve(operation.destination)) {
        settings.save({ storagePath: operation.destination });
      }
      operation.state = 'ready-to-restart';
      operation.progress = 100;
      operation.restartRequired = true;
      operation.error = null;
      operation.publicationPending = false;
      return operation;
    } catch (error) {
      operation.state = 'interrupted';
      operation.error = `The copied storage tree is published, but its settings update needs recovery: ${error.message}`;
      operation.restartRequired = false;
      operation.publicationPending = true;
      return operation;
    }
  }
  operation.state = 'interrupted';
  operation.error = 'The storage move was interrupted by a server restart. The current storage remains available; any staging data was preserved.';
  operation.restartRequired = false;
  operation.publicationPending = false;
  return operation;
}

module.exports = { FILE_NAME, validateOperation, validateJournal, createStorageMoveJournal, recoverAfterRestart };
