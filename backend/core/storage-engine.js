'use strict';

/**
 * DumpBox managed-storage compatibility adapter.
 *
 * This module provides the root-confined filesystem API used by
 * managed-file-store.js without changing DumpBox's on-disk layout or schema.
 *
 * Paths passed to this API are logical paths relative to a configured area;
 * callers must never pass user-supplied absolute filesystem paths.
 */
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

function storageError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function syncFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function commitTemporaryFile(temporary, destination) {
  const parent = path.dirname(destination);
  let committedInfo = null;
  try {
    syncFile(temporary);
    fs.linkSync(temporary, destination);
    committedInfo = fs.lstatSync(destination);
    fs.unlinkSync(temporary);
    syncDirectory(parent);
    return committedInfo;
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    if (committedInfo) {
      try {
        const current = fs.lstatSync(destination);
        if (current.dev === committedInfo.dev && current.ino === committedInfo.ino) fs.unlinkSync(destination);
      } catch {}
      try { syncDirectory(parent); } catch {}
    }
    if (error.code === 'EEXIST') throw storageError(409, 'Destination already exists', 'EEXIST');
    throw error;
  }
}

function createStorageEngine({ activeRoot, trashRoot, roomsRoot } = {}) {
  const configured = { active: activeRoot, trash: trashRoot, rooms: roomsRoot };
  const roots = new Map();

  for (const [area, configuredRoot] of Object.entries(configured)) {
    if (configuredRoot === undefined || configuredRoot === null || configuredRoot === '') continue;
    const root = path.resolve(String(configuredRoot));
    try {
      const info = fs.statSync(root);
      if (!info.isDirectory()) throw storageError(503, `Storage area unavailable: ${area}`);
      roots.set(area, fs.realpathSync(root));
    } catch (error) {
      if (error.status) throw error;
      throw storageError(503, `Storage area unavailable: ${area}`, error.code);
    }
  }

  function getRoot(area) {
    const root = roots.get(area);
    if (!root) throw storageError(503, `Storage area is not configured: ${area}`);
    return root;
  }

  function validateRelativePath(value, { allowRoot = true } = {}) {
    if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value)) {
      throw storageError(400, 'Invalid storage path');
    }
    const parts = value.split('/').filter(Boolean);
    if (parts.some(part => part === '.' || part === '..' || /[\x00-\x1f\x7f]/.test(part))) {
      throw storageError(400, 'Invalid storage path');
    }
    if (!allowRoot && parts.length === 0) throw storageError(400, 'A file path is required');
    if (parts.some(part => part.length > 255)) throw storageError(400, 'Storage path component is too long');
    return parts;
  }

  // Re-lstat every existing component after the walk. This closes the
  // missing-parent window where a writer could plant a symlink before the
  // path was used for a filesystem mutation.
  function assertNoSymlinkChain(root, target) {
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) return;
    let current = root;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      let info;
      try { info = fs.lstatSync(current); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
        throw error;
      }
      if (info.isSymbolicLink()) throw storageError(403, 'Symbolic links are not allowed');
    }
  }

  // Walk existing components with lstat so symlinks are never accepted.
  // Missing leaf/parent components are allowed only when requested by a caller.
  function resolve(relativePath, { area = 'active', allowMissing = false, allowRoot = true } = {}) {
    const root = getRoot(area);
    const parts = validateRelativePath(relativePath, { allowRoot });
    let target = root;
    let missing = false;

    for (const part of parts) {
      target = path.join(target, part);
      if (missing) continue;
      let info;
      try {
        info = fs.lstatSync(target);
      } catch (error) {
        if (allowMissing && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          missing = true;
          continue;
        }
        if (error.code === 'EACCES' || error.code === 'EPERM') throw storageError(403, 'Storage item is not accessible', error.code);
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw storageError(404, 'Storage item not found', error.code);
        throw error;
      }
      if (info.isSymbolicLink()) throw storageError(403, 'Symbolic links are not allowed');
    }

    const normalized = path.resolve(target);
    if (normalized !== root && !normalized.startsWith(root + path.sep)) {
      throw storageError(403, 'Storage path is outside its configured area');
    }
    assertNoSymlinkChain(root, normalized);
    return normalized;
  }

  function ensureDirectory(relativePath, { area = 'active' } = {}) {
    const target = resolve(relativePath, { area, allowMissing: true });
    // Create one component at a time, checking each path before proceeding.
    const root = getRoot(area);
    const parts = validateRelativePath(relativePath);
    let current = root;
    for (const part of parts) {
      current = path.join(current, part);
      let created = false;
      try {
        const info = fs.lstatSync(current);
        if (info.isSymbolicLink() || !info.isDirectory()) throw storageError(409, 'Storage path component is not a directory');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        fs.mkdirSync(current, { mode: 0o700 });
        created = true;
      }
      // Drop Room upload directories are private to the service account.
      fs.chmodSync(current, 0o700);
      if ((fs.statSync(current).mode & 0o777) !== 0o700) throw storageError(503, 'Storage directory permissions are unavailable');
      syncDirectory(current);
      if (created) syncDirectory(path.dirname(current));
    }
    return target;
  }

  function stat(relativePath, options = {}) {
    const target = resolve(relativePath, options);
    const info = fs.statSync(target);
    return {
      path: String(relativePath || '').replace(/^\/+|\/+$/g, ''),
      type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
      size: info.isFile() ? info.size : null,
      modifiedAt: info.mtime.toISOString()
    };
  }

  function syncFilePath(relativePath, { area = 'active' } = {}) {
    const target = resolve(relativePath, { area, allowRoot: false });
    const info = fs.lstatSync(target);
    if (info.isSymbolicLink() || !info.isFile()) throw storageError(400, 'Selected storage item is not a file');
    syncFile(target);
  }

  function secureFilePath(relativePath, { area = 'active', mode = 0o600 } = {}) {
    if (!Number.isInteger(mode) || mode < 0 || (mode & ~0o777) !== 0) {
      throw storageError(400, 'Storage file mode is invalid');
    }
    const target = resolve(relativePath, { area, allowRoot: false });
    const root = getRoot(area);
    let fd;
    try {
      fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const info = fs.fstatSync(fd);
      if (!info.isFile()) throw storageError(400, 'Selected storage item is not a file');
      let openedPath;
      try { openedPath = fs.realpathSync(`/proc/self/fd/${fd}`); }
      catch {
        openedPath = fs.realpathSync(target);
        const current = fs.statSync(openedPath);
        if (current.dev !== info.dev || current.ino !== info.ino) {
          throw storageError(409, 'Storage item changed while it was being secured', 'STORAGE_CHANGED');
        }
      }
      if (openedPath !== root && !openedPath.startsWith(root + path.sep)) {
        throw storageError(403, 'Storage path is outside its configured area');
      }
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } catch (error) {
      if (error.status) throw error;
      if (error.code === 'ELOOP') throw storageError(403, 'Symbolic links are not allowed', error.code);
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function syncDirectoryPath(relativePath = '', { area = 'active' } = {}) {
    const target = resolve(relativePath, { area, allowRoot: true });
    const info = fs.lstatSync(target);
    if (info.isSymbolicLink() || !info.isDirectory()) throw storageError(400, 'Selected storage item is not a directory');
    syncDirectory(target);
  }

  function list(relativePath = '', options = {}) {
    const target = resolve(relativePath, options);
    const info = fs.statSync(target);
    if (!info.isDirectory()) throw storageError(400, 'Selected storage item is not a directory');
    return fs.readdirSync(target, { withFileTypes: true })
      .filter(entry => !entry.isSymbolicLink())
      .filter(entry => entry.isFile() || entry.isDirectory())
      .map(entry => {
        const fullPath = path.join(target, entry.name);
        const entryInfo = fs.lstatSync(fullPath);
        const prefix = String(relativePath || '').replace(/^\/+|\/+$/g, '');
        return {
          name: entry.name,
          path: prefix ? `${prefix}/${entry.name}` : entry.name,
          type: entryInfo.isDirectory() ? 'directory' : 'file',
          size: entryInfo.isFile() ? entryInfo.size : null,
          modifiedAt: entryInfo.mtime.toISOString()
        };
      });
  }

  function createReadStream(relativePath, { start, end, ...options } = {}) {
    const target = resolve(relativePath, { ...options, allowRoot: false });
    const root = getRoot(options.area || 'active');
    let fd;
    try {
      fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const info = fs.fstatSync(fd);
      if (!info.isFile()) throw storageError(400, 'Selected storage item is not a file');
      if (start !== undefined && (!Number.isSafeInteger(start) || start < 0 || start >= info.size)) {
        throw storageError(416, 'Requested byte range is not satisfiable', 'RANGE_NOT_SATISFIABLE');
      }
      if (end !== undefined && (!Number.isSafeInteger(end) || end < (start ?? 0))) {
        throw storageError(416, 'Requested byte range is not satisfiable', 'RANGE_NOT_SATISFIABLE');
      }
      let openedPath;
      try { openedPath = fs.realpathSync(`/proc/self/fd/${fd}`); }
      catch {
        openedPath = fs.realpathSync(target);
        const pathInfo = fs.statSync(openedPath);
        if (pathInfo.dev !== info.dev || pathInfo.ino !== info.ino) {
          throw storageError(409, 'Storage item changed while it was being opened', 'STORAGE_CHANGED');
        }
      }
      if (openedPath !== root && !openedPath.startsWith(root + path.sep)) {
        throw storageError(403, 'Storage path is outside its configured area');
      }
      const streamOptions = { fd, autoClose: true };
      if (start !== undefined) streamOptions.start = start;
      if (end !== undefined) streamOptions.end = Math.min(end, info.size - 1);
      const stream = fs.createReadStream(null, streamOptions);
      stream.dumpboxStat = info;
      fd = undefined;
      return stream;
    } catch (error) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      if (error.status) throw error;
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw storageError(404, 'Storage item not found', error.code);
      if (error.code === 'ELOOP') throw storageError(403, 'Symbolic links are not allowed', error.code);
      if (['EACCES', 'EPERM'].includes(error.code)) throw storageError(403, 'Storage item is not accessible', error.code);
      throw error;
    }
  }

  async function writeStream(relativePath, readable, { area = 'active', overwrite = false } = {}) {
    const target = resolve(relativePath, { area, allowMissing: true, allowRoot: false });
    const parent = path.dirname(target);
    const parentInfo = fs.statSync(parent);
    if (!parentInfo.isDirectory()) throw storageError(400, 'Destination parent is not a directory');
    const temporary = path.join(parent, `.dumpbox-write-${process.pid}-${require('node:crypto').randomBytes(12).toString('hex')}.tmp`);
    const backup = overwrite
      ? path.join(parent, `.dumpbox-write-backup-${process.pid}-${require('node:crypto').randomBytes(12).toString('hex')}.tmp`)
      : null;
    let originalBackedUp = false;
    let committedInfo = null;
    try {
      await pipeline(readable, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      // Flush content before the final name can be observed or referenced by
      // committed metadata. Directory sync below makes the name durable.
      syncFile(temporary);
      // Re-resolve immediately before commit and never overwrite unless requested.
      const checkedTarget = resolve(relativePath, { area, allowMissing: true, allowRoot: false });
      if (checkedTarget !== target) throw storageError(409, 'Destination changed during upload');
      if (!overwrite) {
        try {
          fs.linkSync(temporary, target); // atomic no-overwrite commit on the same filesystem
          committedInfo = fs.lstatSync(target);
          fs.unlinkSync(temporary);
        } catch (error) {
          if (error.code === 'EEXIST') throw storageError(409, 'Destination already exists');
          throw error;
        }
      } else {
        try {
          const existing = fs.lstatSync(target);
          if (existing.isSymbolicLink() || !existing.isFile()) throw storageError(409, 'Destination is not a regular file');
          fs.linkSync(target, backup);
          originalBackedUp = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        fs.renameSync(temporary, target);
        committedInfo = fs.lstatSync(target);
      }
      syncDirectory(parent);
      if (originalBackedUp) {
        // The replacement is durable now; backup deletion is cleanup. If the
        // cleanup barrier fails, keep the committed replacement and report
        // success because its contents and final name were already synced.
        try {
          fs.unlinkSync(backup);
          originalBackedUp = false;
          syncDirectory(parent);
        } catch (cleanupError) {
          console.error('[DumpBox storage] Replacement backup cleanup pending:', cleanupError.message);
        }
      }
      return stat(relativePath, { area });
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      // Restore an overwritten file before returning a failed commit. For a
      // new file, remove only the inode created by this call.
      if (originalBackedUp) {
        try {
          fs.renameSync(backup, target);
          originalBackedUp = false;
          syncDirectory(parent);
        } catch (rollbackError) { error.rollbackError = rollbackError; }
      } else if (committedInfo) {
        try {
          const current = fs.lstatSync(target);
          if (current.dev === committedInfo.dev && current.ino === committedInfo.ino) fs.unlinkSync(target);
        } catch {}
        try { syncDirectory(parent); } catch {}
      }
      if (originalBackedUp) {
        // The backup remains the only known copy of the previous destination.
        // Never remove it if rollback could not restore the prior name.
        console.error('[DumpBox storage] Replacement backup retained:', backup);
      }
      throw error;
    }
  }

  function move(sourcePath, destinationPath, { sourceArea = 'active', destinationArea = sourceArea } = {}) {
    const source = resolve(sourcePath, { area: sourceArea, allowRoot: false });
    const destination = resolve(destinationPath, { area: destinationArea, allowMissing: true, allowRoot: false });
    if (!fs.statSync(source).isFile()) throw storageError(400, 'Only files are supported by this initial adapter');
    if (!fs.statSync(path.dirname(destination)).isDirectory()) throw storageError(404, 'Destination directory not found');

    if (sourceArea === destinationArea) {
      let destinationInfo = null;
      let result;
      try {
        fs.linkSync(source, destination);
        destinationInfo = fs.lstatSync(destination);
        // Make the destination durable before removing the old name.
        syncDirectory(path.dirname(destination));
        result = stat(destinationPath, { area: destinationArea });
      } catch (error) {
        if (destinationInfo) {
          try {
            const current = fs.lstatSync(destination);
            if (current.dev === destinationInfo.dev && current.ino === destinationInfo.ino) fs.unlinkSync(destination);
            syncDirectory(path.dirname(destination));
          } catch (rollbackError) { error.rollbackError = rollbackError; }
        }
        if (error.code === 'EEXIST') throw storageError(409, 'Destination already exists', 'EEXIST');
        throw error;
      }
      try { fs.unlinkSync(source); }
      catch (error) {
        try {
          const current = fs.lstatSync(destination);
          if (current.dev === destinationInfo.dev && current.ino === destinationInfo.ino) fs.unlinkSync(destination);
          syncDirectory(path.dirname(destination));
        } catch (rollbackError) { error.rollbackError = rollbackError; }
        throw error;
      }
      try { syncDirectory(path.dirname(source)); }
      catch (error) {
        // The destination name was synced before source removal, so data is
        // durable. A failed source-directory barrier can leave a duplicate
        // source name after a crash, but cannot lose the moved content.
        console.error('[DumpBox storage] Source unlink durability is uncertain:', error.message);
      }
      return result;
    }

    const temporary = path.join(path.dirname(destination),
      `.dumpbox-move-${process.pid}-${require('node:crypto').randomBytes(12).toString('hex')}.tmp`);
    let destinationInfo = null;
    let result;
    try {
      // Copy into the destination filesystem, then atomically claim the final
      // name without overwriting anything. This also supports cross-device moves.
      fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
      destinationInfo = commitTemporaryFile(temporary, destination);
      result = stat(destinationPath, { area: destinationArea });
      // Only remove the source after a complete destination exists.
      fs.unlinkSync(source);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      if (destinationInfo) {
        try {
          const current = fs.lstatSync(destination);
          if (current.dev === destinationInfo.dev && current.ino === destinationInfo.ino) {
            fs.unlinkSync(destination);
            syncDirectory(path.dirname(destination));
          }
        } catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      if (error.code === 'EEXIST' && !destinationInfo) {
        throw storageError(409, 'Destination already exists', 'EEXIST');
      }
      throw error;
    }
    try { syncDirectory(path.dirname(source)); }
    catch (error) {
      // The destination was synced before the source unlink. A stale source
      // name may reappear after a crash, but the moved data remains durable.
      console.error('[DumpBox storage] Source unlink durability is uncertain:', error.message);
    }
    return result;
  }

  function copy(sourcePath, destinationPath, { sourceArea = 'active', destinationArea = sourceArea } = {}) {
    const source = resolve(sourcePath, { area: sourceArea, allowRoot: false });
    const destination = resolve(destinationPath, { area: destinationArea, allowMissing: true, allowRoot: false });
    if (!fs.statSync(source).isFile()) throw storageError(400, 'Only files are supported by this initial adapter');
    if (!fs.statSync(path.dirname(destination)).isDirectory()) throw storageError(404, 'Destination directory not found');
    const temporary = path.join(path.dirname(destination),
      `.dumpbox-copy-${process.pid}-${require('node:crypto').randomBytes(12).toString('hex')}.tmp`);
    let committedInfo = null;
    try {
      fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
      committedInfo = commitTemporaryFile(temporary, destination);
      return stat(destinationPath, { area: destinationArea });
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      if (committedInfo) {
        try {
          const current = fs.lstatSync(destination);
          if (current.dev === committedInfo.dev && current.ino === committedInfo.ino) {
            fs.unlinkSync(destination);
            syncDirectory(path.dirname(destination));
          }
        } catch (rollbackError) { error.rollbackError = rollbackError; }
      }
      if (error.code === 'EEXIST' && !committedInfo) {
        throw storageError(409, 'Destination already exists', 'EEXIST');
      }
      throw error;
    }
  }

  function trash(relativePath) {
    return move(relativePath, relativePath, { sourceArea: 'active', destinationArea: 'trash' });
  }

  function restore(relativePath) {
    return move(relativePath, relativePath, { sourceArea: 'trash', destinationArea: 'active' });
  }

  function health() {
    const result = {};
    for (const [area, root] of roots) {
      try {
        const info = fs.statSync(root);
        result[area] = { available: info.isDirectory(), root };
      } catch {
        result[area] = { available: false };
      }
    }
    return result;
  }

  return Object.freeze({ resolve, ensureDirectory, stat, syncFile: syncFilePath, secureFile: secureFilePath, syncDirectory: syncDirectoryPath,
    list, createReadStream, writeStream, move, copy, trash, restore, health });
}

module.exports = { createStorageEngine };
