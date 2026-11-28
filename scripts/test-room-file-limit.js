'use strict';

// Bounded boundary tests for the advertised 2 GB Drop Room per-file limit.
// Uses synthetic file descriptors; no multi-gigabyte fixture is written.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOM_FILE_LIMIT_BYTES,
  ROOM_FILE_TOO_LARGE,
  assertRoomFileSizes,
  roomUploadLimitError
} = require('../backend/core/room-upload-limits');

let passed = 0;
const ok = (name) => { passed++; console.log('PASS ' + name); };

assert.equal(ROOM_FILE_LIMIT_BYTES, 2 * 1024 * 1024 * 1024);
ok('per-file limit is exactly 2 GiB');

assertRoomFileSizes([]);
assertRoomFileSizes([{ size: 0 }]);
assertRoomFileSizes([{ size: ROOM_FILE_LIMIT_BYTES - 1 }]);
assertRoomFileSizes([{ size: ROOM_FILE_LIMIT_BYTES }]);
assertRoomFileSizes([{ size: 1024 }, { size: ROOM_FILE_LIMIT_BYTES }]);
ok('below, exactly at, and multiple files at the boundary are accepted');

function rejects(files) {
  try { assertRoomFileSizes(files); }
  catch (error) {
    assert.equal(error.status, 413);
    assert.equal(error.code, 'ROOM_FILE_TOO_LARGE');
    return;
  }
  assert.fail('oversized file was accepted');
}
rejects([{ size: ROOM_FILE_LIMIT_BYTES + 1 }]);
rejects([{ size: 1024 }, { size: ROOM_FILE_LIMIT_BYTES + 1 }]);
rejects([{ size: 1024, truncated: true }]);
rejects([{}]);
ok('above-boundary, truncated and unsized files are rejected with 413');

assert.equal(roomUploadLimitError({ code: 'LIMIT_FILE_SIZE' }), ROOM_FILE_TOO_LARGE);
assert.equal(roomUploadLimitError({ code: 'LIMIT_FILE_COUNT' }), null);
assert.equal(roomUploadLimitError(null), null);
ok('multer file-size errors are classified as the same clear 413');

const root = path.resolve(__dirname, '..');
const roomsSource = fs.readFileSync(path.join(root, 'backend/core/rooms.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'backend/server.js'), 'utf8');
assert.match(serverSource, /fileSize:\s*ROOM_FILE_LIMIT_BYTES/);
assert.match(roomsSource, /assertRoomFileSizes\(req\.files\)/);
assert.match(roomsSource, /roomUploadLimitError\(error\)/);
assert.match(roomsSource, /10 \* 1024 \* 1024 \* 1024/);
ok('multer, handler and independent 10 GB aggregate limit are wired in source');

console.log(`Room per-file limit checks passed (${passed}).`);
