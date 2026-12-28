'use strict';
/*
 * Unit tests for uniqueArchiveEntryName (ZIP duplicate-name deduplication).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

// Import the function directly from the module. The module requires db/quota
// at load time, so we stub them before requiring.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-zip-unit-test-'));
const DATA_DIR = path.join(ROOT, 'data');
const STORAGE_DIR = path.join(ROOT, 'storage');
process.env.DUMPBOX_DATA_DIR = DATA_DIR;
process.env.DUMPBOX_STORAGE_DIR = STORAGE_DIR;
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(STORAGE_DIR, { recursive: true });
for (const name of ['active', 'trash', 'rooms']) {
  fs.mkdirSync(path.join(STORAGE_DIR, name), { recursive: true });
}
// file-operations loads db.js at require time; create a minimal valid DB.
const Database = require('better-sqlite3');
const db = new Database(path.join(DATA_DIR, 'dumpbox.db'));
db.exec('CREATE TABLE t(x)');
db.close();

const { uniqueArchiveEntryName, safeArchiveEntryName } = require('../core/file-operations');

test('safeArchiveEntryName strips traversal and control characters', () => {
  assert.equal(safeArchiveEntryName('../../etc/passwd'), 'etc/passwd');
  assert.equal(safeArchiveEntryName('C:/Windows/System32'), 'Windows/System32');
  // Control characters cause the whole part to be dropped; leading/trailing
  // dots are also dropped, leaving a default 'file' name.
  assert.equal(safeArchiveEntryName('a\x00b\x1fc'), 'file');
  assert.equal(safeArchiveEntryName(''), 'file');
  assert.equal(safeArchiveEntryName('   '), '   ');
});

test('uniqueArchiveEntryName keeps first occurrence unchanged', () => {
  const used = new Set();
  assert.equal(uniqueArchiveEntryName('report.pdf', used), 'report.pdf');
  assert.ok(used.has('report.pdf'.toLowerCase()));
});

test('uniqueArchiveEntryName suffixes duplicates deterministically', () => {
  const used = new Set();
  assert.equal(uniqueArchiveEntryName('report.pdf', used), 'report.pdf');
  assert.equal(uniqueArchiveEntryName('report.pdf', used), 'report (1).pdf');
  assert.equal(uniqueArchiveEntryName('report.pdf', used), 'report (2).pdf');
  assert.equal(uniqueArchiveEntryName('image.PNG', used), 'image.PNG');
  assert.equal(uniqueArchiveEntryName('image.png', used), 'image (1).png');
});

test('uniqueArchiveEntryName is case-insensitive (Windows-safe)', () => {
  const used = new Set();
  assert.equal(uniqueArchiveEntryName('Report.PDF', used), 'Report.PDF');
  assert.equal(uniqueArchiveEntryName('report.pdf', used), 'report (1).pdf');
});

test('uniqueArchiveEntryName keeps folder structure intact', () => {
  const used = new Set();
  assert.equal(uniqueArchiveEntryName('folder/report.pdf', used), 'folder/report.pdf');
  assert.equal(uniqueArchiveEntryName('folder/report.pdf', used), 'folder/report (1).pdf');
});

test('uniqueArchiveEntryName preserves extension for suffix', () => {
  const used = new Set();
  assert.equal(uniqueArchiveEntryName('archive.tar.gz', used), 'archive.tar.gz');
  assert.equal(uniqueArchiveEntryName('archive.tar.gz', used), 'archive.tar (1).gz');
});
