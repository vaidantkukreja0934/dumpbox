'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '../..');
const hostPort = require('./host-adapter').getHostPort();
const DATA = hostPort.paths.data;
const SETTINGS_FILE = path.join(DATA, 'server-settings.json');
const registrationEnvironment = process.env.DUMPBOX_REGISTRATION_ENABLED;
if (registrationEnvironment !== undefined && !['true', 'false'].includes(registrationEnvironment)) {
  throw new Error('DUMPBOX_REGISTRATION_ENABLED must be "true" or "false"');
}
const DEFAULTS = Object.freeze({
  webdavEnabled: true,
  localDropEnabled: true,
  dropRoomsEnabled: true,
  registrationEnabled: registrationEnvironment === 'true',
  trashRetentionDays: 0,
  smbEnabled: false,
  smbInterfaces: null,
  smbShareName: null,
  smbUsers: null,
  smbPendingRevocations: [],
  smbShareDescription: null,
  smbSharedFolders: [],
  smbOnboardingCompleted: false,
  universalDropEnabled: false,
  universalDropMaxFileGb: 2,
  universalDropMaxTotalGb: 10,
  universalDropPublicBaseUrl: null,
  universalDropTunnel: 'none',
});

function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DumpBox settings must be a JSON object');
  for (const key of ['webdavEnabled', 'localDropEnabled', 'dropRoomsEnabled', 'registrationEnabled', 'universalDropEnabled']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new Error(`DumpBox setting ${key} must be boolean`);
  }
  for (const key of ['universalDropMaxFileGb', 'universalDropMaxTotalGb']) {
    if (value[key] !== undefined && (!Number.isFinite(Number(value[key])) || Number(value[key]) < 1 || Number(value[key]) > 1024)) {
      throw new Error(`DumpBox setting ${key} must be between 1 and 1024 GB`);
    }
  }
  if (value.universalDropMaxFileGb !== undefined && value.universalDropMaxTotalGb !== undefined &&
      Number(value.universalDropMaxTotalGb) < Number(value.universalDropMaxFileGb)) {
    throw new Error('DumpBox setting universalDropMaxTotalGb must be at least universalDropMaxFileGb');
  }
  if (value.universalDropPublicBaseUrl !== undefined && value.universalDropPublicBaseUrl !== null) {
    const raw = value.universalDropPublicBaseUrl;
    if (typeof raw !== 'string' || raw.length > 2048) throw new Error('DumpBox setting universalDropPublicBaseUrl must be a https URL');
    let parsed;
    try { parsed = new URL(raw); } catch { throw new Error('DumpBox setting universalDropPublicBaseUrl must be a https URL'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
      throw new Error('DumpBox setting universalDropPublicBaseUrl must be a https URL without credentials, query or fragment');
    }
  }
  if (value.universalDropTunnel !== undefined && !['none', 'tailscale-funnel'].includes(value.universalDropTunnel)) {
    throw new Error('DumpBox setting universalDropTunnel must be "none" or "tailscale-funnel"');
  }
  if (value.uploadMaxGb !== undefined && (!Number.isFinite(Number(value.uploadMaxGb)) || Number(value.uploadMaxGb) < 1 || Number(value.uploadMaxGb) > 1024)) {
    throw new Error('DumpBox setting uploadMaxGb must be between 1 and 1024 GB');
  }
  if (value.trashRetentionDays !== undefined && (!Number.isSafeInteger(value.trashRetentionDays) || value.trashRetentionDays < 0 || value.trashRetentionDays > 3650)) {
    throw new Error('DumpBox setting trashRetentionDays must be an integer from 0 to 3650; 0 disables automatic trash cleanup');
  }
  if (value.storagePath !== undefined && (typeof value.storagePath !== 'string' || !path.isAbsolute(value.storagePath) || value.storagePath.length > 4096 || value.storagePath.includes('\0'))) {
    throw new Error('DumpBox setting storagePath must be a valid absolute path');
  }
  if (value.smbEnabled !== undefined && typeof value.smbEnabled !== 'boolean') {
    throw new Error('DumpBox setting smbEnabled must be boolean');
  }
  if (value.smbInterfaces !== undefined && value.smbInterfaces !== null) {
    // Legacy installations may have persisted [] for automatic discovery. Treat
    // it as automatic rather than rejecting existing settings on upgrade.
    if (!(Array.isArray(value.smbInterfaces) && value.smbInterfaces.length === 0)) {
      const { normalizeInterfaces } = require('./smb-config');
      const { error } = normalizeInterfaces(value.smbInterfaces);
      if (error) throw new Error(`DumpBox setting smbInterfaces: ${error}`);
    }
  }
  if (value.smbShareName !== undefined && value.smbShareName !== null) {
    if (typeof value.smbShareName !== 'string' || !/^[A-Za-z0-9_ -]{1,32}$/.test(value.smbShareName)) {
      throw new Error('DumpBox setting smbShareName is invalid (letters, numbers, spaces, underscores, dashes; max 32)');
    }
  }
  if (value.smbUsers !== undefined && value.smbUsers !== null) {
    if (!Array.isArray(value.smbUsers) || value.smbUsers.length > 200) {
      throw new Error('DumpBox setting smbUsers must contain at most 200 users');
    }
    for (const user of value.smbUsers) {
      if (!user || typeof user !== 'object' || Array.isArray(user) ||
          typeof user.username !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(user.username) ||
          typeof user.createdAt !== 'string' || !Number.isFinite(Date.parse(user.createdAt))) {
        throw new Error('DumpBox setting smbUsers contains an invalid user entry');
      }
    }
  }
  if (value.smbPendingRevocations !== undefined && value.smbPendingRevocations !== null) {
    if (!Array.isArray(value.smbPendingRevocations) || value.smbPendingRevocations.length > 500) {
      throw new Error('DumpBox setting smbPendingRevocations must contain at most 500 entries');
    }
    for (const entry of value.smbPendingRevocations) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          typeof entry.username !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(entry.username) ||
          typeof entry.reason !== 'string' || entry.reason.length > 200 ||
          typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))) {
        throw new Error('DumpBox setting smbPendingRevocations contains an invalid entry');
      }
    }
  }
  if (value.smbShareDescription !== undefined && value.smbShareDescription !== null) {
    if (typeof value.smbShareDescription !== 'string' || value.smbShareDescription.length > 120 || /[\r\n\0]/.test(value.smbShareDescription)) {
      throw new Error('DumpBox setting smbShareDescription must be a single line of at most 120 characters');
    }
  }
  if (value.smbSharedFolders !== undefined && value.smbSharedFolders !== null) {
    const { isSafeSharedFolderPath, SMB_MAX_SHARED_FOLDERS } = require('./smb-config');
    if (!Array.isArray(value.smbSharedFolders) || value.smbSharedFolders.length > SMB_MAX_SHARED_FOLDERS) {
      throw new Error(`DumpBox setting smbSharedFolders must contain at most ${SMB_MAX_SHARED_FOLDERS} folders`);
    }
    for (const entry of value.smbSharedFolders) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          !isSafeSharedFolderPath(entry.path) ||
          typeof entry.readOnly !== 'boolean') {
        throw new Error('DumpBox setting smbSharedFolders contains an invalid entry');
      }
    }
    const seen = new Set();
    for (const entry of value.smbSharedFolders) {
      const key = entry.path.toLowerCase();
      if (seen.has(key)) throw new Error(`DumpBox setting smbSharedFolders lists "${entry.path}" twice`);
      seen.add(key);
    }
  }
  if (value.smbOnboardingCompleted !== undefined && typeof value.smbOnboardingCompleted !== 'boolean') {
    throw new Error('DumpBox setting smbOnboardingCompleted must be boolean');
  }
  if (value.updatedAt !== undefined && (typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)))) {
    throw new Error('DumpBox setting updatedAt is invalid');
  }
  return value;
}

function readPersisted() {
  try {
    return validateSettings(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`[DumpBox settings] Invalid saved settings at ${SETTINGS_FILE}: ${error.message}`, { cause: error });
  }
}

function get() {
  const saved = readPersisted();
  return { ...DEFAULTS, ...saved };
}

function prepare(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('DumpBox settings patch must be an object');
  const current = readPersisted();
  return validateSettings({ ...DEFAULTS, ...current, ...patch, updatedAt: new Date().toISOString() });
}

function preparePartial(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('DumpBox settings patch must be an object');
  const current = readPersisted();
  return validateSettings({ ...current, ...patch, updatedAt: new Date().toISOString() });
}

function replace(value) {
  const next = validateSettings(value);
  fs.mkdirSync(DATA, { recursive: true });
  const temporary = `${SETTINGS_FILE}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let file;
  let directory;
  try {
    file = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.fsyncSync(file);
    fs.closeSync(file);
    file = undefined;
    fs.renameSync(temporary, SETTINGS_FILE);
    directory = fs.openSync(DATA, fs.constants.O_RDONLY);
    fs.fsyncSync(directory);
  } catch (error) {
    if (file !== undefined) { try { fs.closeSync(file); } catch {} }
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  } finally {
    if (directory !== undefined) fs.closeSync(directory);
  }
  return next;
}

function save(patch) { return replace(prepare(patch)); }

function getStoragePath() {
  const savedPath = get().storagePath;
  if (typeof savedPath === 'string' && path.isAbsolute(savedPath)) return path.resolve(savedPath);
  return hostPort.paths.storage;
}

module.exports = { ROOT, DATA, SETTINGS_FILE, get, save, prepare, preparePartial, snapshot: readPersisted, replace,
  getStoragePath, validateSettings };
