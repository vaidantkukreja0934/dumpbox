'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');

// Archives created before the secret-exclusion fix may contain this entry.
// Accept it so those backups still restore, but never write it to the staging
// area: a backup must not be able to replace the running server's signing key.
const LEGACY_SESSION_SECRET = 'data/.session-secret';

function openBackupFile(filePath, { confinedRoot } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (error) {
    if (error.code === 'ELOOP') throw new Error('Backup source contains a symbolic link.');
    throw error;
  }
  try {
    const before = fs.fstatSync(fd);
    const named = fs.lstatSync(filePath);
    if (!before.isFile() || named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino) {
      throw new Error('Backup source contains an unsafe file type.');
    }
    let openedPath;
    try { openedPath = fs.realpathSync(`/proc/self/fd/${fd}`); }
    catch {
      openedPath = fs.realpathSync(filePath);
      const pathInfo = fs.statSync(openedPath);
      if (pathInfo.dev !== before.dev || pathInfo.ino !== before.ino) {
        throw new Error('Backup source changed while it was being checked.');
      }
    }
    if (confinedRoot && openedPath !== confinedRoot && !openedPath.startsWith(confinedRoot + path.sep)) {
      throw new Error('Backup storage file escaped its configured root.');
    }
    return { fd, before };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function assertBackupFileUnchanged(filePath, fd, before) {
  const after = fs.fstatSync(fd);
  const finalName = fs.lstatSync(filePath);
  if (!finalName.isFile() || finalName.isSymbolicLink() || finalName.dev !== after.dev || finalName.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error('Backup source changed while it was being checked.');
  }
  return after;
}

async function* readBackupChunks(fd, chunkSize = 1024 * 1024) {
  let position = 0;
  while (true) {
    const buffer = Buffer.allocUnsafe(chunkSize);
    const bytesRead = await new Promise((resolve, reject) => {
      fs.read(fd, buffer, 0, buffer.length, position, (error, count) => error ? reject(error) : resolve(count));
    });
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function hashRegularFile(filePath, options = {}) {
  const { fd, before } = openBackupFile(filePath, options);
  try {
    const hash = crypto.createHash('sha256');
    for await (const chunk of readBackupChunks(fd)) hash.update(chunk);
    const after = assertBackupFileUnchanged(filePath, fd, before);
    return { size: after.size, sha256: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

function createVerifiedBackupStream(filePath, expected, options = {}) {
  return Readable.from((async function* () {
    const { fd, before } = openBackupFile(filePath, options);
    let bytes = 0;
    const hash = crypto.createHash('sha256');
    try {
      for await (const chunk of readBackupChunks(fd)) {
        bytes += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
      const after = assertBackupFileUnchanged(filePath, fd, before);
      const actualHash = hash.digest('hex');
      if (bytes !== expected.size || after.size !== expected.size || actualHash !== expected.sha256) {
        throw new Error('Backup source changed after its integrity manifest was created.');
      }
    } finally {
      fs.closeSync(fd);
    }
  })());
}

async function createBackupIntegrity({ databasePath, settingsPath, storagePath, maxEntries = 250000, maxBytes = 1024 ** 4 } = {}) {
  const files = [];
  let totalBytes = 0;
  const add = async (filePath, name, options) => {
    if (!isAllowedEntry(name) || name === 'manifest.json' || name === LEGACY_SESSION_SECRET || name.endsWith('/')) {
      throw new Error('Backup source has an invalid archive path.');
    }
    const result = await hashRegularFile(filePath, options);
    totalBytes += result.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > maxBytes) throw new Error('Backup expands beyond the supported size.');
    files.push({ path: name, ...result });
    if (files.length > maxEntries) throw new Error('Backup contains too many files.');
  };
  await add(databasePath, 'data/dumpbox.db');
  await add(settingsPath, 'data/server-settings.json');
  const rootInfo = await fsp.lstat(storagePath);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Backup storage root is unsafe.');
  const canonicalStorageRoot = await fsp.realpath(storagePath);
  const visit = async (directory, relative = '') => {
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/') || entry.name.includes('\\') || entry.name.includes('\0')) {
        throw new Error('Backup storage contains an unsafe file name.');
      }
      const absolute = path.join(directory, entry.name);
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      const info = await fsp.lstat(absolute);
      if (info.isSymbolicLink()) throw new Error('Backup storage contains a symbolic link.');
      if (info.isDirectory()) await visit(absolute, child);
      else if (info.isFile()) await add(absolute, `storage/${child}`, { confinedRoot: canonicalStorageRoot });
      else throw new Error('Backup storage contains an unsupported file type.');
    }
  };
  await visit(storagePath);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { algorithm: 'sha256', files };
}

function isAllowedEntry(name) {
  return name === 'manifest.json' ||
    name === 'data' ||
    name === 'storage' ||
    ['data/dumpbox.db', 'data/server-settings.json', LEGACY_SESSION_SECRET].includes(name) ||
    name.startsWith('storage/');
}

function extractBackup(zipPath, destination) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openError, zip) => {
      if (openError) return reject(new Error('This file is not a valid DumpBox backup archive.'));
      let entries = 0;
      let expandedBytes = 0;
      let extractedBytes = 0;
      let skippedBytes = 0;
      const extractedIntegrity = new Map();
      let failed = false;
      const seen = new Set();
      const found = new Set();
      const fail = error => {
        if (failed) return;
        failed = true;
        try { zip.close(); } catch {}
        reject(error);
      };
      zip.on('error', fail);
      zip.on('entry', entry => {
        if (failed) return;
        entries += 1;
        if (entries > 250000) return fail(new Error('Backup contains too many files.'));
        const rawName = entry.fileName;
        if (!rawName || rawName.includes('\\') || rawName.includes('\0') || path.posix.isAbsolute(rawName)) return fail(new Error('Backup contains an unsafe file path.'));
        const directory = rawName.endsWith('/');
        const name = directory ? rawName.slice(0, -1) : rawName;
        const parts = name.split('/');
        if (parts.some(part => !part || part === '.' || part === '..')) return fail(new Error('Backup contains an unsafe file path.'));
        if (!isAllowedEntry(name)) return fail(new Error('Backup contains files that do not belong to DumpBox.'));
        if (seen.has(name)) return fail(new Error('Backup contains duplicate file entries.'));
        seen.add(name);
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode && mode !== (directory ? 0o040000 : 0o100000)) return fail(new Error('Backup contains an unsupported file type.'));
        expandedBytes += entry.uncompressedSize;
        if (!Number.isSafeInteger(expandedBytes) || expandedBytes > 1024 * 1024 * 1024 * 1024) return fail(new Error('Backup expands beyond the supported size.'));
        const target = path.resolve(destination, ...parts);
        if (!target.startsWith(`${path.resolve(destination)}${path.sep}`)) return fail(new Error('Backup contains an unsafe file path.'));
        const isDirectory = directory || mode === 0o040000;
        if (name === LEGACY_SESSION_SECRET) {
          // Legacy compatibility only. Do not create the file (or a directory
          // with that name) in the staging area; the active secret is kept.
          if (isDirectory) return fail(new Error('Backup contains an unsafe file path.'));
          skippedBytes += entry.uncompressedSize;
          return zip.readEntry();
        }
        if (isDirectory) {
          // Directory entries do not write their payload as file data.
          skippedBytes += entry.uncompressedSize;
          fsp.mkdir(target, { recursive: true }).then(() => { if (!failed) zip.readEntry(); }).catch(fail);
          return;
        }
        try {
          const stat = fs.statfsSync(destination);
          const freeBytes = stat.bavail * stat.bsize;
          const reserveBytes = 256 * 1024 * 1024;
          // expandedBytes counts every entry seen so far, including entries
          // already written and entries we deliberately skip. Subtract both so
          // this compares current free space with only the bytes that still
          // need to be written.
          const remainingBytes = expandedBytes - extractedBytes - skippedBytes;
          if (freeBytes < remainingBytes + reserveBytes) {
            return fail(new Error('Not enough free disk space to safely extract this backup. Free up space and try again.'));
          }
        } catch { return fail(new Error('Could not verify free disk space before extracting the backup.')); }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return fail(streamError);
          const hash = crypto.createHash('sha256');
          const hashStream = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk); } });
          fsp.mkdir(path.dirname(target), { recursive: true })
            .then(() => pipeline(stream, hashStream, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 })))
            .then(() => {
              found.add(name);
              if (name !== 'manifest.json') extractedIntegrity.set(name, { size: entry.uncompressedSize, sha256: hash.digest('hex') });
              extractedBytes += entry.uncompressedSize;
              if (!failed) zip.readEntry();
            })
            .catch(fail);
        });
      });
      zip.on('end', () => {
        if (failed) return;
        const storagePath = path.join(destination, 'storage');
        let storageDirectory = false;
        try { storageDirectory = fs.lstatSync(storagePath).isDirectory(); } catch {}
        if (!found.has('manifest.json') || !found.has('data/dumpbox.db') || !found.has('data/server-settings.json') || !storageDirectory) return fail(new Error('This backup is missing required DumpBox data.'));
        let manifest;
        try { manifest = JSON.parse(fs.readFileSync(path.join(destination, 'manifest.json'), 'utf8')); } catch {}
        if (!manifest || manifest.product !== 'DumpBox' || manifest.formatVersion !== 1) return fail(new Error('This DumpBox backup format is not supported.'));
        if (manifest.integrity !== undefined) {
          const expected = manifest.integrity;
          if (!expected || expected.algorithm !== 'sha256' || !Array.isArray(expected.files) || expected.files.length !== extractedIntegrity.size) {
            return fail(new Error('Backup integrity manifest is invalid.'));
          }
          const expectedPaths = new Set();
          for (const item of expected.files) {
            if (!item || typeof item.path !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0 ||
                !/^[a-f0-9]{64}$/.test(item.sha256 || '') || !isAllowedEntry(item.path) || item.path === 'manifest.json' || item.path === LEGACY_SESSION_SECRET || expectedPaths.has(item.path)) {
              return fail(new Error('Backup integrity manifest is invalid.'));
            }
            expectedPaths.add(item.path);
            const actual = extractedIntegrity.get(item.path);
            if (!actual || actual.size !== item.size || actual.sha256 !== item.sha256) return fail(new Error(`Backup integrity check failed for ${item.path}.`));
          }
          if ([...extractedIntegrity.keys()].some(name => !expectedPaths.has(name))) return fail(new Error('Backup integrity manifest does not cover every payload file.'));
        }
        resolve(manifest);
      });
      zip.readEntry();
    });
  });
}

module.exports = { extractBackup, createBackupIntegrity, createVerifiedBackupStream, isAllowedEntry, LEGACY_SESSION_SECRET };
