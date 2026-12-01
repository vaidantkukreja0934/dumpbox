'use strict';

/*
 * Standalone self-check for backend/core/mime-infer.js.
 * Run: node scripts/test-mime-infer.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inferFileMimeSync } = require('../backend/core/mime-infer');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-mime-'));
function fixture(name, bytes) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, bytes);
  return p;
}

let passed = 0;
function check(label, actual, expected) {
  assert.equal(actual, expected, `${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  passed++;
}

// --- Magic-byte sniffing ---
check('jpeg', inferFileMimeSync(fixture('a.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), { declaredMime: 'application/octet-stream', name: 'a.jpg' }), 'image/jpeg');
check('png', inferFileMimeSync(fixture('a.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')])), { declaredMime: 'application/octet-stream', name: 'a.png' }), 'image/png');
check('gif', inferFileMimeSync(fixture('a.gif', Buffer.from('GIF89a...')), {}), 'image/gif');
check('bmp', inferFileMimeSync(fixture('a.bmp', Buffer.from('BMxxx')), {}), 'image/bmp');
check('pdf', inferFileMimeSync(fixture('a.pdf', Buffer.from('%PDF-1.7')), { declaredMime: 'application/octet-stream', name: 'a.pdf' }), 'application/pdf');
check('docx zip w/ ext', inferFileMimeSync(fixture('r.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])), { declaredMime: 'application/octet-stream', name: 'r.docx' }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
check('zip generic', inferFileMimeSync(fixture('r.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])), {}), 'application/zip');
check('gzip', inferFileMimeSync(fixture('a.gz', Buffer.from([0x1f, 0x8b, 0x08])), {}), 'application/gzip');
check('rar', inferFileMimeSync(fixture('a.rar', Buffer.concat([Buffer.from('Rar!'), Buffer.from([0x1a, 0x07, 0x00])])), {}), 'application/vnd.rar');
check('7z', inferFileMimeSync(fixture('a.7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])), {}), 'application/x-7z-compressed');
check('id3 mp3', inferFileMimeSync(fixture('a.mp3', Buffer.from('ID3\n')), {}), 'audio/mpeg');
check('flac', inferFileMimeSync(fixture('a.flac', Buffer.from('fLaC')), {}), 'audio/flac');
check('ogg', inferFileMimeSync(fixture('a.ogg', Buffer.from('OggS')), {}), 'audio/ogg');
check('sqlite', inferFileMimeSync(fixture('a.db', Buffer.from('SQLite format 3\0')), {}), 'application/vnd.sqlite3');
check('webp', inferFileMimeSync(fixture('a.webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), {}), 'image/webp');
check('wav', inferFileMimeSync(fixture('a.wav', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')])), {}), 'audio/wav');
check('avi', inferFileMimeSync(fixture('a.avi', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI ')])), {}), 'video/x-msvideo');
check('mp4', inferFileMimeSync(fixture('a.mp4', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom')])), {}), 'video/mp4');

// HEIC mislabeled as .jpg with a specific (wrong) declared MIME — signature wins.
check('heic as jpg', inferFileMimeSync(fixture('photo.jpg', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic')])), { declaredMime: 'image/jpeg', name: 'photo.jpg' }), 'image/heic');
check('heif', inferFileMimeSync(fixture('a.heif', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheif')])), {}), 'image/heif');
check('avif', inferFileMimeSync(fixture('a.avif', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif')])), {}), 'image/avif');

// --- Declared specific MIME is kept when bytes are inconclusive ---
check('declared specific kept', inferFileMimeSync(fixture('a.json', Buffer.from('{}')), { declaredMime: 'application/json', name: 'a.json' }), 'application/json');
check('declared with params kept', inferFileMimeSync(fixture('a.png', Buffer.from('no sig')), { declaredMime: 'image/png; charset=binary', name: 'a.png' }), 'image/png');

// --- Extension fallback when neither signature nor specific declared type ---
check('ext txt fallback', inferFileMimeSync(fixture('notes.md', Buffer.from('hello')), { declaredMime: 'application/octet-stream', name: 'notes.md' }), 'text/markdown');
check('ext image fallback', inferFileMimeSync(fixture('x.heic', Buffer.from('no sig')), { declaredMime: 'application/octet-stream', name: 'x.heic' }), 'image/heic');
check('unknown stays octet-stream', inferFileMimeSync(fixture('blob.zzz', Buffer.from('data')), { declaredMime: 'application/octet-stream', name: 'blob.zzz' }), 'application/octet-stream');
check('no declared no ext', inferFileMimeSync(fixture('blob', Buffer.from('data')), {}), 'application/octet-stream');

// --- Missing/unreadable file degrades to declared/extension ---
check('missing file -> ext', inferFileMimeSync(path.join(tmp, 'nope.pdf'), { declaredMime: 'application/octet-stream', name: 'nope.pdf' }), 'application/pdf');
check('missing file -> declared', inferFileMimeSync(path.join(tmp, 'nope'), { declaredMime: 'video/webm', name: 'nope' }), 'video/webm');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`mime-infer: ${passed} checks passed`);
