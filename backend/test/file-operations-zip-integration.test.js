'use strict';
/*
 * Integration-style tests for ZIP entry deduplication.
 *
 * Uses archiver (same library as /api/files/zip) together with
 * uniqueArchiveEntryName (the dedup helper already wired into the endpoint)
 * to produce real ZIP archives, then inspects them with yauzl to verify:
 *   - every entry name is unique
 *   - all expected file contents are present
 *   - nested folders are preserved
 *   - case-insensitive collisions are suffixed (Windows-safe)
 *   - unusual/sanitised names remain valid and unique
 *
 * No db.js / full server bootstrap is needed: we feed file metadata directly.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const yauzl = require('yauzl');

// file-operations.js loads ./db and ./quota at require time. uniqueArchiveEntryName
// and safeArchiveEntryName are pure functions with no runtime dependency on those
// modules, so we stub them out to avoid bootstrapping the full DumpBox database.
const Module = require('module');
const coreDir = path.join(__dirname, '..', 'core');
const stubDb = new Module('stub-db', null);
stubDb.exports = { folderExistsForUser: () => true, escapeLike: (v) => v };
Module._cache[path.join(coreDir, 'db.js')] = stubDb;
const stubQuota = new Module('stub-quota', null);
stubQuota.exports = {
  assertUserQuota: () => {},
  reserveUserQuota: () => {},
  consumeQuotaReservation: () => {},
  releaseQuotaReservation: () => {},
};
Module._cache[path.join(coreDir, 'quota.js')] = stubQuota;

const { uniqueArchiveEntryName, safeArchiveEntryName } = require('../core/file-operations');

// Minimal safeArchiveEntryName wrapper used by the endpoint for each entry.
function entryName(originalName, folder, used) {
  const safe = safeArchiveEntryName(originalName);
  const prefixed = folder ? `${folder}/${safe}` : safe;
  return uniqueArchiveEntryName(prefixed, used);
}

function buildZip(entries) {
  const used = new Set();
  const zip = archiver('zip', { zlib: { level: 9 } });
  const chunks = [];
  zip.on('data', chunk => chunks.push(chunk));
  for (const { originalName, folder, content } of entries) {
    const name = entryName(originalName, folder, used);
    zip.append(content, { name });
  }
  return new Promise((resolve, reject) => {
    zip.on('error', reject);
    zip.finalize();
    zip.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function readZip(zipBuffer) {
  const zipPath = path.join(os.tmpdir(), `dumpbox-zip-test-${Date.now()}.zip`);
  fs.writeFileSync(zipPath, zipBuffer);
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) return reject(err);
      const entries = [];
      zip.on('entry', entry => { entries.push(entry); zip.readEntry(); });
      zip.on('end', async () => {
        try {
          const contents = {};
          for (const entry of entries) {
            contents[entry.fileName] = await readEntry(zip, entry);
          }
          zip.close();
          fs.unlinkSync(zipPath);
          resolve({ zip, entries, contents });
        } catch (e) {
          try { zip.close(); } catch {}
          reject(e);
        }
      });
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

function readEntry(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      const chunks = [];
      stream.on('data', c => chunks.push(c));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  });
}

test('duplicate filenames get deterministic suffixed names, all contents present', async () => {
  const zipBuffer = await buildZip([
    { originalName: 'report.pdf', content: Buffer.from('content-one') },
    { originalName: 'report.pdf', content: Buffer.from('content-two') },
    { originalName: 'report.pdf', content: Buffer.from('content-three') },
  ]);
  const { zip, entries, contents } = await readZip(zipBuffer);
  try {
    const names = entries.map(e => e.fileName);
    assert.equal(names.length, 3, `Expected 3 entries, got ${names.length}: ${JSON.stringify(names)}`);
    const unique = new Set(names);
    assert.equal(unique.size, names.length, `All entry names must be unique: ${JSON.stringify(names)}`);
    assert.ok(names.includes('report.pdf'), `report.pdf should exist: ${JSON.stringify(names)}`);
    assert.ok(names.includes('report (1).pdf'), `report (1).pdf should exist: ${JSON.stringify(names)}`);
    assert.ok(names.includes('report (2).pdf'), `report (2).pdf should exist: ${JSON.stringify(names)}`);

    assert.equal(contents['report.pdf'].toString(), 'content-one');
    assert.equal(contents['report (1).pdf'].toString(), 'content-two');
    assert.equal(contents['report (2).pdf'].toString(), 'content-three');
  } finally {
    zip.close();
  }
});

test('nested folder structure is preserved with dedup per folder', async () => {
  const zipBuffer = await buildZip([
    { originalName: 'a.txt', folder: 'docs', content: Buffer.from('root-a') },
    { originalName: 'a.txt', folder: 'docs/sub', content: Buffer.from('nested-a') },
    { originalName: 'b.txt', folder: 'docs', content: Buffer.from('root-b') },
  ]);
  const { zip, entries, contents } = await readZip(zipBuffer);
  try {
    const names = entries.map(e => e.fileName);
    assert.equal(names.length, 3, `Expected 3 entries, got ${names.length}: ${JSON.stringify(names)}`);
    const unique = new Set(names);
    assert.equal(unique.size, names.length, `All entry names must be unique: ${JSON.stringify(names)}`);
    assert.ok(names.includes('docs/a.txt'), `docs/a.txt should exist: ${JSON.stringify(names)}`);
    assert.ok(names.includes('docs/sub/a.txt'), `docs/sub/a.txt should exist: ${JSON.stringify(names)}`);
    assert.ok(names.includes('docs/b.txt'), `docs/b.txt should exist: ${JSON.stringify(names)}`);

    assert.equal(contents['docs/a.txt'].toString(), 'root-a');
    assert.equal(contents['docs/sub/a.txt'].toString(), 'nested-a');
    assert.equal(contents['docs/b.txt'].toString(), 'root-b');
  } finally {
    zip.close();
  }
});

test('case-insensitive collisions are suffixed (Windows-safe)', async () => {
  const zipBuffer = await buildZip([
    { originalName: 'Report.PDF', content: Buffer.from('upper-case') },
    { originalName: 'report.pdf', content: Buffer.from('lower-case') },
  ]);
  const { zip, entries, contents } = await readZip(zipBuffer);
  try {
    const names = entries.map(e => e.fileName);
    assert.equal(names.length, 2, `Expected 2 entries, got ${names.length}: ${JSON.stringify(names)}`);
    const unique = new Set(names);
    assert.equal(unique.size, names.length, `All entry names must be unique: ${JSON.stringify(names)}`);
    assert.ok(names.includes('Report.PDF'), `Report.PDF should exist: ${JSON.stringify(names)}`);
    assert.ok(names.includes('report (1).pdf'), `report (1).pdf should exist: ${JSON.stringify(names)}`);

    assert.equal(contents['Report.PDF'].toString(), 'upper-case');
    assert.equal(contents['report (1).pdf'].toString(), 'lower-case');
  } finally {
    zip.close();
  }
});

test('unusual characters are sanitised and entries remain unique', async () => {
  const zipBuffer = await buildZip([
    { originalName: 'weird<>:"/\\|?*.txt', content: Buffer.from('weird-name') },
    { originalName: 'weird<>:"/\\|?*.txt', content: Buffer.from('weird-name-dup') },
  ]);
  const { zip, entries, contents } = await readZip(zipBuffer);
  try {
    const names = entries.map(e => e.fileName);
    assert.equal(names.length, 2, `Expected 2 entries, got ${names.length}: ${JSON.stringify(names)}`);
    const unique = new Set(names);
    assert.equal(unique.size, names.length, `All entry names must be unique: ${JSON.stringify(names)}`);
    // safeArchiveEntryName removes traversal/control chars and empty parts;
    // other unsafe chars (< > " | ? *) survive sanitisation but entries must
    // still be unique.
    for (const name of names) {
      assert.ok(!name.includes('..'), `No traversal in ${name}`);
    }

    assert.equal(contents[names[0]].toString(), 'weird-name');
    assert.equal(contents[names[1]].toString(), 'weird-name-dup');
  } finally {
    zip.close();
  }
});

test('extension is preserved when suffixing duplicates', async () => {
  const zipBuffer = await buildZip([
    { originalName: 'archive.tar.gz', content: Buffer.from('first') },
    { originalName: 'archive.tar.gz', content: Buffer.from('second') },
  ]);
  const { zip, entries, contents } = await readZip(zipBuffer);
  try {
    const names = entries.map(e => e.fileName);
    assert.equal(names.length, 2, `Expected 2 entries, got ${names.length}: ${JSON.stringify(names)}`);
    assert.ok(names.includes('archive.tar.gz'), `archive.tar.gz should exist: ${JSON.stringify(names)}`);
    assert.ok(names.includes('archive.tar (1).gz'), `archive.tar (1).gz should exist: ${JSON.stringify(names)}`);
    const unique = new Set(names);
    assert.equal(unique.size, names.length, `All entry names must be unique: ${JSON.stringify(names)}`);

    assert.equal(contents['archive.tar.gz'].toString(), 'first');
    assert.equal(contents['archive.tar (1).gz'].toString(), 'second');
  } finally {
    zip.close();
  }
});

test('empty file list produces an empty ZIP', async () => {
  const zipBuffer = await buildZip([]);
  const { zip, entries } = await readZip(zipBuffer);
  try {
    assert.equal(entries.length, 0, `Expected 0 entries, got ${entries.length}`);
  } finally {
    zip.close();
  }
});
