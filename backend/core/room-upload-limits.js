'use strict';

// The Drop Room UI advertises this per-file cap; keep it in one server-side
// definition so multer and the post-parse check cannot disagree.
const ROOM_FILE_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;

const ROOM_FILE_TOO_LARGE = Object.assign(
  new Error('Each Drop Room file must be 2 GB or less'),
  { status: 413, code: 'ROOM_FILE_TOO_LARGE' }
);

function assertRoomFileSizes(files, limit = ROOM_FILE_LIMIT_BYTES) {
  for (const file of files || []) {
    if (file?.truncated || !Number.isFinite(Number(file?.size)) || Number(file.size) > limit) {
      throw ROOM_FILE_TOO_LARGE;
    }
  }
}

function roomUploadLimitError(error) {
  if (error?.code === 'LIMIT_FILE_SIZE') return ROOM_FILE_TOO_LARGE;
  return null;
}

module.exports = { ROOM_FILE_LIMIT_BYTES, ROOM_FILE_TOO_LARGE, assertRoomFileSizes, roomUploadLimitError };
