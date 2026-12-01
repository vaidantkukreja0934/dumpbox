'use strict';

/**
 * MIME inference for uploads.
 *
 * Clients (browsers, WebDAV clients, mobile apps) frequently send a generic
 * `application/octet-stream` (or nothing) even for well-known formats, which
 * breaks preview icons and inline previews. This module upgrades such uploads
 * to a specific MIME type:
 *
 *   1. Magic-byte sniffing of the first 64 bytes, which is definitive for
 *      binary formats and also catches mislabeled files (e.g. a HEIC image
 *      uploaded as .jpg with a `image/jpeg` content type).
 *   2. Extension fallback when the bytes carry no definitive signature.
 *
 * Only the first 64 bytes are read, so large files are never loaded into
 * memory and streaming behavior is unaffected.
 */

const fs = require('node:fs');
const path = require('node:path');

const HEAD_BYTES = 64;

// Values clients send when they do not know the real type.
const GENERIC_MIME = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/x-www-form-urlencoded',
  'application/unknown',
  'text/plain'
]);

const EXT_MIME = Object.freeze({
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif',
  '.ico': 'image/vnd.microsoft.icon',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html', '.xhtml': 'application/xhtml+xml',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.yaml': 'application/yaml', '.yml': 'application/yaml', '.log': 'text/plain',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip',
  '.tar': 'application/x-tar', '.tgz': 'application/gzip',
  '.7z': 'application/x-7z-compressed', '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf', '.epub': 'application/epub+zip',
  '.key': 'application/x-iwork-keynote-sffkey',
  '.pages': 'application/x-iwork-pages-sffpages',
  '.numbers': 'application/x-iwork-numbers-sffnumbers',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.wma': 'audio/x-ms-wma', '.aiff': 'audio/aiff', '.aif': 'audio/aiff',
  '.mid': 'audio/midi', '.midi': 'audio/midi',
  '.m4v': 'video/mp4', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv', '.ts': 'video/mp2t', '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp', '.srt': 'application/x-subrip'
});

// ZIP-based container formats that need their extension to be told apart.
const ZIP_CONTAINER_EXT = Object.freeze({
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.epub': 'application/epub+zip'
});

function sniffMime(head, name) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
      head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return 'image/png';
  const ascii = head.toString('latin1');
  if (head.length >= 6 && (ascii.slice(0, 6) === 'GIF87a' || ascii.slice(0, 6) === 'GIF89a')) return 'image/gif';
  if (head.length >= 2 && ascii.slice(0, 2) === 'BM') return 'image/bmp';
  if (head.length >= 5 && ascii.slice(0, 5) === '%PDF-') return 'application/pdf';
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    return ZIP_CONTAINER_EXT[path.extname(String(name || '')).toLowerCase()] || 'application/zip';
  }
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'application/gzip';
  if (head.length >= 7 && ascii.slice(0, 4) === 'Rar!' && head[4] === 0x1a && head[5] === 0x07) return 'application/vnd.rar';
  if (head.length >= 6 && head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf &&
      head[4] === 0x27 && head[5] === 0x1c) return 'application/x-7z-compressed';
  if (head.length >= 3 && ascii.slice(0, 3) === 'ID3') return 'audio/mpeg';
  if (head.length >= 4 && ascii.slice(0, 4) === 'fLaC') return 'audio/flac';
  if (head.length >= 4 && ascii.slice(0, 4) === 'OggS') return 'audio/ogg';
  if (head.length >= 16 && ascii.slice(0, 16) === 'SQLite format 3\0') return 'application/vnd.sqlite3';
  if (head.length >= 12 && ascii.slice(0, 4) === 'RIFF') {
    const kind = ascii.slice(8, 12);
    if (kind === 'WEBP') return 'image/webp';
    if (kind === 'WAVE') return 'audio/wav';
    if (kind === 'AVI ') return 'video/x-msvideo';
  }
  if (head.length >= 12 && ascii.slice(4, 8) === 'ftyp') {
    const brand = ascii.slice(8, 12);
    if (brand === 'heic' || brand === 'heix') return 'image/heic';
    if (brand === 'hevc' || brand === 'hevx' || brand === 'heif' || brand === 'mif1' || brand === 'msf1') return 'image/heif';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'M4A ') return 'audio/mp4';
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  return null;
}

/**
 * Infer a concrete MIME type for the file at `filePath`.
 *
 * Returns a specific type when the first bytes (or the extension, as a last
 * resort) say what the file is; otherwise the declared type or
 * `application/octet-stream`.
 */
function inferFileMimeSync(filePath, { declaredMime = null, name } = {}) {
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
      head = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing/unreadable file: fall through to declared/extension logic.
  }
  const sniffed = head.length ? sniffMime(head, name) : null;
  if (sniffed) return sniffed;
  const declared = String(declaredMime || '').split(';', 1)[0].trim().toLowerCase();
  if (declared && !GENERIC_MIME.has(declared)) return declared;
  return EXT_MIME[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

module.exports = { inferFileMimeSync };
