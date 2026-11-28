'use strict';

/**
 * Virtual storage roots.
 *
 * Every user-facing tree has exactly two immutable top-level entries: DUMP
 * and FILES. They are backed by the EXISTING physical directories
 * `<user>/DUMP` and `<user>/FILES`, and by the EXISTING logical folder
 * namespace used in SQLite (`@dump` for DUMP, plain names / '' for FILES).
 * This module only translates between the two namespaces at API boundaries;
 * it never moves, copies or rewrites stored data.
 *
 * Legacy callers that pass `@dump` / plain folder paths keep working: those
 * paths are returned unchanged unless the caller opted into virtual paths.
 */

const DUMP_FOLDER = '@dump';
const VIRTUAL_DUMP = 'DUMP';
const VIRTUAL_FILES = 'FILES';

function normalize(input) {
  return String(input == null ? '' : input)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/');
}

function isVirtualPath(input) {
  const value = normalize(input);
  return value === VIRTUAL_DUMP || value.startsWith(VIRTUAL_DUMP + '/') ||
    value === VIRTUAL_FILES || value.startsWith(VIRTUAL_FILES + '/');
}

/** Public path (virtual or legacy) -> logical folder path used in SQLite. */
function toLogical(input) {
  const value = normalize(input);
  if (value === VIRTUAL_DUMP) return DUMP_FOLDER;
  if (value.startsWith(VIRTUAL_DUMP + '/')) return DUMP_FOLDER + value.slice(VIRTUAL_DUMP.length);
  if (value === VIRTUAL_FILES) return '';
  if (value.startsWith(VIRTUAL_FILES + '/')) return value.slice(VIRTUAL_FILES.length + 1);
  return value;
}

/** Logical folder path used in SQLite -> public virtual path (idempotent). */
function fromLogical(input) {
  const value = normalize(input);
  if (value === DUMP_FOLDER) return VIRTUAL_DUMP;
  if (value.startsWith(DUMP_FOLDER + '/')) return VIRTUAL_DUMP + value.slice(DUMP_FOLDER.length);
  if (!value) return VIRTUAL_FILES;
  // Already a public virtual path; never double-prefix it.
  if (value === VIRTUAL_DUMP || value === VIRTUAL_FILES ||
      value.startsWith(VIRTUAL_DUMP + '/') || value.startsWith(VIRTUAL_FILES + '/')) return value;
  return VIRTUAL_FILES + '/' + value;
}

/** True for the logical or virtual path of either root collection itself. */
function isRootPath(input) {
  const value = normalize(input);
  return value === '' || value.toLowerCase() === DUMP_FOLDER.toLowerCase() ||
    value === VIRTUAL_DUMP || value === VIRTUAL_FILES;
}

/** A folder/file named DUMP or FILES may never be created at any level. */
function isReservedRootLabel(name) {
  const value = String(name == null ? '' : name).trim().toLowerCase();
  return value === VIRTUAL_DUMP.toLowerCase() || value === VIRTUAL_FILES.toLowerCase();
}

function folderRowsFromLogical(rows) {
  return (rows || []).map((row) => ({
    ...row,
    path: fromLogical(row.path),
    name: row.path ? fromLogical(row.path).split('/').pop() : row.name
  }));
}

function fileRowsFromLogical(rows) {
  return (rows || []).map((row) => ({ ...row, folder: fromLogical(row.folder) }));
}

function virtualRootRows() {
  const at = new Date().toISOString();
  return [
    { id: 'root-dump', name: VIRTUAL_DUMP, path: VIRTUAL_DUMP, created_at: at, virtual: true },
    { id: 'root-files', name: VIRTUAL_FILES, path: VIRTUAL_FILES, created_at: at, virtual: true }
  ];
}

/** True when a folder row represents one of the two immutable roots. */
function isRootFolderRow(row) {
  if (!row) return false;
  const value = normalize(row.path);
  return value === DUMP_FOLDER || value.toLowerCase() === VIRTUAL_DUMP.toLowerCase() ||
    value === '' || value.toLowerCase() === VIRTUAL_FILES.toLowerCase();
}

/** Shared guard for folder mutations. Returns an error object or null. */
function rootMutationError(row) {
  if (!isRootFolderRow(row)) return null;
  return Object.assign(new Error('This storage root cannot be changed.'), {
    status: 400, code: 'IMMUTABLE_ROOT'
  });
}

module.exports = {
  DUMP_FOLDER,
  VIRTUAL_DUMP,
  VIRTUAL_FILES,
  normalize,
  isVirtualPath,
  toLogical,
  fromLogical,
  isRootPath,
  isRootFolderRow,
  rootMutationError,
  isReservedRootLabel,
  folderRowsFromLogical,
  fileRowsFromLogical,
  virtualRootRows
};
