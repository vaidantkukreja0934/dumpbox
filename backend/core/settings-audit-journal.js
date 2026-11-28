'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const JOURNAL_FILE = '.dumpbox-feature-settings.pending.json';
const AUDIT_ACTION = 'admin.settings.features.update';
const SETTINGS_KEYS = Object.freeze([
  'webdavEnabled', 'localDropEnabled', 'dropRoomsEnabled',
  'registrationEnabled', 'uploadMaxGb', 'trashRetentionDays', 'updatedAt',
  'universalDropEnabled', 'universalDropMaxFileGb', 'universalDropMaxTotalGb',
  'universalDropPublicBaseUrl', 'universalDropTunnel'
]);

function fail(message, status = 500, code = 'SETTINGS_RECOVERY_FAILED') {
  throw Object.assign(new Error(message), { status, code });
}

function createSettingsAuditJournal({ db, dataDir, settings, fileSystem = fs } = {}) {
  if (!db || !path.isAbsolute(String(dataDir || '')) || !settings ||
      typeof settings.snapshot !== 'function' || typeof settings.prepare !== 'function' ||
      typeof settings.replace !== 'function' || typeof settings.validateSettings !== 'function') {
    throw new TypeError('Feature settings recovery needs a database, data directory, and settings service');
  }

  const root = path.resolve(dataDir);
  const journalPath = path.join(root, JOURNAL_FILE);

  function capture(value, key) {
    if (Object.prototype.hasOwnProperty.call(value, key)) return { present: true, value: value[key] };
    return { present: false };
  }

  function validCapture(value, key) {
    if (!value || typeof value !== 'object' || typeof value.present !== 'boolean') {
      fail('Feature settings recovery journal is invalid');
    }
    if (!value.present) return { present: false };
    try { settings.validateSettings({ [key]: value.value }); }
    catch { fail('Feature settings recovery journal contains invalid settings'); }
    return { present: true, value: value.value };
  }

  function readJournal() {
    let info;
    try { info = fileSystem.lstatSync(journalPath); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o077) !== 0) {
      fail('Feature settings recovery journal is unsafe; refusing to start');
    }
    const noFollow = fileSystem.constants.O_NOFOLLOW || 0;
    let fd;
    let raw;
    try {
      fd = fileSystem.openSync(journalPath, fileSystem.constants.O_RDONLY | noFollow);
      const opened = fileSystem.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
        fail('Feature settings recovery journal changed while opening; refusing to start');
      }
      raw = fileSystem.readFileSync(fd, 'utf8');
    } finally { if (fd !== undefined) fileSystem.closeSync(fd); }

    let record;
    try { record = JSON.parse(raw); }
    catch { fail('Feature settings recovery journal is malformed; refusing to start'); }
    if (!record || record.version !== 1 || !/^[a-f0-9-]{36}$/.test(record.operationId || '') ||
        typeof record.requestId !== 'string' || !record.requestId || record.requestId.length > 80 ||
        /[\x00-\x1f\x7f]/.test(record.requestId) || record.action !== AUDIT_ACTION ||
        !record.changes || typeof record.changes !== 'object' || Array.isArray(record.changes)) {
      fail('Feature settings recovery journal is invalid');
    }
    const changes = {};
    for (const [key, change] of Object.entries(record.changes)) {
      if (!SETTINGS_KEYS.includes(key) || !change || typeof change !== 'object') {
        fail('Feature settings recovery journal contains an unsupported key');
      }
      changes[key] = {
        before: validCapture(change.before, key),
        after: validCapture(change.after, key)
      };
    }
    if (!Object.keys(changes).length) fail('Feature settings recovery journal has no changes');
    return { version: 1, operationId: record.operationId, requestId: record.requestId, action: AUDIT_ACTION, changes };
  }

  function syncDirectory() {
    let fd;
    try {
      fd = fileSystem.openSync(root, fileSystem.constants.O_RDONLY);
      fileSystem.fsyncSync(fd);
    } finally { if (fd !== undefined) fileSystem.closeSync(fd); }
  }

  function prepare({ beforeSettings, afterSettings, keys, requestId } = {}) {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 80 ||
        /[\x00-\x1f\x7f]/.test(requestId)) {
      fail('Feature settings update has no valid request identifier', 500, 'INVALID_REQUEST_ID');
    }
    if (!Array.isArray(keys) || !keys.length || keys.some(key => !SETTINGS_KEYS.includes(key))) {
      fail('Feature settings update contains unsupported keys', 400, 'INVALID_SETTING');
    }
    let before;
    let after;
    try {
      before = settings.validateSettings(beforeSettings);
      after = settings.validateSettings(afterSettings);
    } catch { fail('Feature settings update contains invalid settings', 400, 'INVALID_SETTING'); }
    const existing = readJournal();
    if (existing) fail('A feature settings update is awaiting recovery', 503, 'RECOVERY_PENDING');
    const changes = {};
    for (const key of [...new Set(keys)]) changes[key] = { before: capture(before, key), after: capture(after, key) };
    const record = { version: 1, operationId: crypto.randomUUID(), requestId, action: AUDIT_ACTION, changes };
    const temporaryPath = `${journalPath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd;
    try {
      fd = fileSystem.openSync(temporaryPath, 'wx', 0o600);
      fileSystem.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
      fileSystem.fsyncSync(fd);
      fileSystem.closeSync(fd);
      fd = undefined;
      fileSystem.linkSync(temporaryPath, journalPath);
      fileSystem.unlinkSync(temporaryPath);
      syncDirectory();
      return record.operationId;
    } catch (error) {
      if (fd !== undefined) { try { fileSystem.closeSync(fd); } catch {} }
      try { fileSystem.unlinkSync(temporaryPath); } catch {}
      if (error.code === 'EEXIST') fail('A feature settings update is awaiting recovery', 503, 'RECOVERY_PENDING');
      throw error;
    }
  }

  function clear(operationId) {
    const record = readJournal();
    if (!record) return false;
    if (record.operationId !== operationId) fail('Feature settings recovery journal belongs to another operation');
    fileSystem.unlinkSync(journalPath);
    syncDirectory();
    return true;
  }

  function isAt(snapshot, side, changes) {
    return Object.entries(changes).every(([key, change]) => {
      const expected = change[side];
      const actual = capture(snapshot, key);
      return actual.present === expected.present && (!actual.present || Object.is(actual.value, expected.value));
    });
  }

  function applyChanges(snapshot, side, changes) {
    const next = { ...snapshot };
    for (const [key, change] of Object.entries(changes)) {
      const expected = change[side];
      if (expected.present) next[key] = expected.value;
      else delete next[key];
    }
    return next;
  }

  function recover() {
    const record = readJournal();
    if (!record) return { status: 'none' };
    const committed = !!db.prepare(`SELECT 1 FROM audit_events
      WHERE request_id=? AND action=? AND result='success' ORDER BY id DESC LIMIT 1`).get(record.requestId, record.action);
    const snapshot = settings.snapshot();
    const expectedSide = committed ? 'after' : 'before';
    const alternateSide = committed ? 'before' : 'after';
    if (!isAt(snapshot, expectedSide, record.changes)) {
      if (!isAt(snapshot, alternateSide, record.changes)) {
        fail('Feature settings recovery found a conflicting change; journal preserved');
      }
      settings.replace(applyChanges(snapshot, expectedSide, record.changes));
    }
    fileSystem.unlinkSync(journalPath);
    syncDirectory();
    return { status: committed ? 'completed' : 'rolled-back', operationId: record.operationId };
  }

  return Object.freeze({ prepare, clear, recover, journalPath });
}

module.exports = { createSettingsAuditJournal, JOURNAL_FILE, AUDIT_ACTION, SETTINGS_KEYS };
