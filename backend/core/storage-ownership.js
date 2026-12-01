'use strict';

/**
 * Centralized storage ownership and path resolution (Phase 2B).
 *
 * A file row resolves to a physical location via:
 *
 *   file row -> owner (user_id) -> authorized storage subtree
 *
 * Layout:
 *   - 'subtree' rows: ACTIVE/u<userId>/<stored_name> ; TRASH/u<userId>/<stored_name>
 *   - 'legacy' rows:  ACTIVE/<stored_name>                ; TRASH/<stored_name>
 *
 * The legacy flat layout is read and written as-is until a separately
 * authorized migration transitions it. New rows always use the subtree layout.
 */

const path = require('node:path');
const fs = require('node:fs');

const STORAGE_ROOT_SUBTREE = 'subtree';
const STORAGE_ROOT_LEGACY = 'legacy';

// SMB-exposed top-level namespaces inside each user subtree.
const SMB_TOP_DUMP = 'DUMP';
const SMB_TOP_FILES = 'FILES';
const RESERVED_TOP_LABELS = new Set([SMB_TOP_DUMP, SMB_TOP_FILES]);

/**
 * Has the top-level segment of a logical folder path collided with a reserved
 * SMB namespace label? (User-facing folder names must not shadow DUMP/FILES.)
 */
function isReservedTopLabel(value) {
  const first = String(value || '').replace(/^\/+|\/+$/g, '').split('/')[0];
  return RESERVED_TOP_LABELS.has(first);
}

/**
 * Canonicalize and validate a logical folder path before it reaches the
 * filesystem resolver. Missing folders mean the storage root (empty string),
 * which is how root-level files are represented.
 */
function validateLogicalFolder(folder) {
  if (folder === undefined || folder === null) return '';
  if (typeof folder !== 'string' || folder.length > 1024) {
    throw Object.assign(new Error('Invalid folder path'), { status: 400, code: 'INVALID_PATH' });
  }
  const normalized = folder.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.endsWith('/') || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw Object.assign(new Error('Invalid folder path'), { status: 400, code: 'INVALID_PATH' });
  }
  const clean = normalized.replace(/^\/+|\/+$/g, '');
  if (clean) {
    for (const part of clean.split('/')) {
      if (!part || part === '.' || part === '..' || part.length > 255) {
        throw Object.assign(new Error('Invalid folder path'), { status: 400, code: 'INVALID_PATH' });
      }
    }
  }
  return clean;
}

/**
 * Owned file operations must receive a complete row. A subtree row without a
 * folder previously fell back to the storage root, which hid files after move
 * or copy. Fail closed instead so incomplete metadata cannot misresolve.
 */
function assertOwnedRowComplete(row, area = 'active') {
  if (!row || typeof row !== 'object') {
    throw Object.assign(new Error('File storage row is missing'), { status: 500, code: 'STORAGE_METADATA_INCOMPLETE' });
  }
  ownerSegment(row.user_id);
  const name = row.stored_name;
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') ||
      name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name)) {
    throw Object.assign(new Error('Invalid stored filename for ownership resolution'), { status: 400 });
  }
  if (row.storage_root === STORAGE_ROOT_SUBTREE && area === 'active' && typeof row.folder !== 'string') {
    throw Object.assign(new Error('File storage row is missing its folder'), { status: 500, code: 'STORAGE_METADATA_INCOMPLETE' });
  }
  return row;
}

/**
 * Logical folder -> physical relative path inside a user subtree.
 *
 * - '@dump' is the DUMP area. It is a real directory tree, not a flat dropbox:
 *   files in '@dump/<sub>' live under DUMP/<sub>/ exactly as shown on the
 *   website. SMB and WebDAV use the same physical paths.
 * - '@smb' is a legacy internal label with no user-facing meaning: its rows
 *   flatten into the FILES root.
 * - Everything else preserves its logical hierarchy under FILES/.
 *
 * Returns the path relative to the user segment (e.g. "FILES/a/b/x").
 */
function logicalToSubtreeRel(folder, storedName) {
  if (typeof storedName !== 'string' || !storedName || storedName.includes('/') ||
      storedName.includes('\\') || storedName === '.' || storedName === '..' ||
      /[\x00-\x1f\x7f]/.test(storedName)) {
    throw Object.assign(new Error('Invalid stored filename for ownership resolution'), { status: 400 });
  }
  const clean = validateLogicalFolder(folder);
  if (clean.startsWith('@dump/')) {
    return `${SMB_TOP_DUMP}/${clean.slice(6)}/${storedName}`;
  }
  if (clean === '@dump') return `${SMB_TOP_DUMP}/${storedName}`;
  let rest = clean;
  if (rest === '@smb' || rest.startsWith('@smb/')) {
    rest = rest.slice(5).replace(/^\/+/, '');
  }
  if (!rest) return `${SMB_TOP_FILES}/${storedName}`;
  // A user folder may itself be named DUMP/FILES below the FILES root (e.g.
  // an SMB-created `FILES/DUMP/`); only the structural top level is reserved,
  // and that never reaches this resolver (rows never carry the FILES prefix).
  return `${SMB_TOP_FILES}/${rest}/${storedName}`;
}

/** Parent directory (relative to the user segment) for a logical folder. */
function logicalToSubtreeDir(folder) {
  const clean = validateLogicalFolder(folder);
  if (clean.startsWith('@dump/')) return `${SMB_TOP_DUMP}/${clean.slice(6)}`;
  if (clean === '@dump') return SMB_TOP_DUMP;
  let rest = clean;
  if (rest === '@smb' || rest.startsWith('@smb/')) rest = rest.slice(5).replace(/^\/+/, '');
  if (!rest) return SMB_TOP_FILES;
  return `${SMB_TOP_FILES}/${rest}`;
}

/**
 * Create the physical directory tree for a logical folder inside the user
 * subtree. Safe: rejects symlink components and non-directory parents.
 */
function ensurePhysicalFolderTree(activeRoot, userId, folder) {
  const userDir = ensureUserSubtree(activeRoot, userId);
  const rel = logicalToSubtreeDir(folder);
  let current = userDir;
  for (const part of String(rel).split('/')) {
    current = path.join(current, part);
    let info;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
      info = fs.lstatSync(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('Storage user subtree is unsafe');
    }
    fs.chmodSync(current, 0o700);
  }
}

/**
 * Recursively remove a user folder's physical mirror after its logical tree
 * was deleted. Only removes paths strictly inside the user subtree, refuses
 * symlink components, and never touches the subtree root itself.
 */
function removePhysicalFolderTree(activeRoot, userId, folder) {
  const userRoot = path.resolve(activeRoot, ownerSegment(userId));
  const rel = logicalToSubtreeDir(folder);
  let current = userRoot;
  for (const part of String(rel).split('/')) {
    current = path.join(current, part);
    if (current === userRoot) return;
    let info;
    try { info = fs.lstatSync(current); }
    catch { return; }
    if (info.isSymbolicLink()) return;
  }
  if (current === userRoot || !current.startsWith(userRoot + path.sep)) return;
  try { fs.rmSync(current, { recursive: true, force: true }); } catch {}
}

/**
 * Best-effort removal of empty directories created while mirroring a folder
 * move that later failed. Never throws: cleanup must not mask the original
 * failure or change the database rollback outcome. Symlinks and non-empty
 * directories stop the walk, so real content is never touched.
 */
function pruneEmptyMirrorDirs(activeRoot, userId, folder, { parentOnly = false } = {}) {
  try {
    const userRoot = path.resolve(activeRoot, ownerSegment(userId));
    let current = path.resolve(userRoot, logicalToSubtreeDir(folder));
    if (parentOnly) current = path.dirname(current);
    while (current !== userRoot && current.startsWith(userRoot + path.sep)) {
      let info;
      try { info = fs.lstatSync(current); }
      catch { return; }
      if (info.isSymbolicLink() || !info.isDirectory()) return;
      try { fs.rmdirSync(current); }
      catch { return; }
      current = path.dirname(current);
    }
  } catch {}
}

function ownerSegment(userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('Invalid owner id');
  return `u${id}`;
}

function isOwnerSegment(segment) {
  return /^u[1-9][0-9]*$/.test(String(segment || ''));
}

function ownerIdFromSegment(segment) {
  if (!isOwnerSegment(segment)) return null;
  return Number(segment.slice(1));
}

/**
 * Physical relative path for a file row inside an area root.
 * @param {object} row file row with user_id, stored_name, storage_root
 * @param {string} area 'active' | 'trash'
 */
function relPathForRow(row, area = 'active') {
  const storageRoot = row && row.storage_root === STORAGE_ROOT_SUBTREE ? STORAGE_ROOT_SUBTREE : STORAGE_ROOT_LEGACY;
  const name = row && row.stored_name;
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') ||
      name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name)) {
    throw Object.assign(new Error('Invalid stored filename for ownership resolution'), { status: 400 });
  }
  if (storageRoot === STORAGE_ROOT_SUBTREE) {
    if (area === 'trash') return `${ownerSegment(row.user_id)}/${name}`;
    return `${ownerSegment(row.user_id)}/${logicalToSubtreeRel(row.folder, name)}`;
  }
  return name;
}

function ensureUserSubtree(activeRoot, userId) {
  const segment = ownerSegment(userId);
  const target = path.join(activeRoot, segment);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(target);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Storage user subtree is unsafe');
  }
  // SMB exposes these two virtual roots as the only top-level entries. Ensure
  // they exist for every user subtree so the share tree is always complete;
  // they are structural containers with no folder rows (reconciler skips them).
  for (const root of [SMB_TOP_DUMP, SMB_TOP_FILES]) {
    const child = path.join(target, root);
    fs.mkdirSync(child, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(child);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('Storage root is unsafe');
    }
    fs.chmodSync(child, 0o700);
  }
  // The subtree root stays writable on purpose: SMB clients derive a share's
  // maximal access from the share root, so a read-only root is reported as a
  // read-only share (iPadOS Files then mounts it read-only). Entries created
  // here are relocated into FILES/ by the reconciler.
  fs.chmodSync(target, 0o700);
  return target;
}

function subtreeRel(userId, storedName) {
  return `${ownerSegment(userId)}/${storedName}`;
}

module.exports = {
  STORAGE_ROOT_SUBTREE,
  STORAGE_ROOT_LEGACY,
  SMB_TOP_DUMP,
  SMB_TOP_FILES,
  RESERVED_TOP_LABELS,
  isReservedTopLabel,
  validateLogicalFolder,
  assertOwnedRowComplete,
  logicalToSubtreeRel,
  logicalToSubtreeDir,
  ownerSegment,
  isOwnerSegment,
  ownerIdFromSegment,
  relPathForRow,
  subtreeRel,
  ensureUserSubtree,
  ensurePhysicalFolderTree,
  pruneEmptyMirrorDirs,
  removePhysicalFolderTree
};
