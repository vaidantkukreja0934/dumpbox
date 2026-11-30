'use strict';
/* C-09: note-share expiry updates must use the same bounded validation as creation. */
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-note-expiry-'));
process.env.DUMPBOX_DATA_DIR = path.join(tmp, 'data');
process.env.DUMPBOX_STORAGE_DIR = path.join(tmp, 'storage');
fs.mkdirSync(process.env.DUMPBOX_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.DUMPBOX_STORAGE_DIR, { recursive: true });

const ACTIVE = path.join(tmp, 'active');
const TRASH = path.join(tmp, 'trash');
fs.mkdirSync(ACTIVE, { recursive: true });
fs.mkdirSync(TRASH, { recursive: true });

const { db } = require('../backend/core/db');
const mountNotes = require('../backend/notes');
const { parseExpirySeconds, MIN_EXPIRY_SECONDS, MAX_EXPIRY_SECONDS } = require('../backend/core/share-expiry');

const handlers = new Map();
const record = (method) => (routePath, ...middleware) => {
  handlers.set(`${method} ${routePath}`, middleware[middleware.length - 1]);
};
const app = {
  get: record('GET'), post: record('POST'), patch: record('PATCH'),
  delete: record('DELETE'), put: record('PUT'), use() {}
};
const auth = (req, res, next) => next();
const audit = { record() {} };
mountNotes({
  app, db, auth, bcrypt: { hash: async (value) => value, compare: async () => false },
  parseShareOptions: () => { throw new Error('parseShareOptions should not be used by expiry updates'); },
  upload: { array: () => (_req, _res, next) => next(), single: () => (_req, _res, next) => next() },
  ensureFolderTree: () => {}, ACTIVE,
  TRASH, throttle: { check: () => ({ blocked: false }), recordFailure() {}, recordSuccess() {} },
  audit, uploadMaxBytes: 1024 * 1024, uniqueStoredName: () => 'file'
});

const now = new Date().toISOString();
db.prepare('INSERT INTO notes(id,user_id,title,body,created_at,updated_at) VALUES(?,?,?,?,?,?)')
  .run(1, 1, 'Expiry test', 'body', now, now);
const token = 'note-expiry-regression-token';
db.prepare('INSERT INTO note_shares(token,note_id,created_at,expires_at,max_views,view_count,revoked_at,allow_download) VALUES(?,?,?,?,?,0,NULL,1)')
  .run(token, 1, now, now, null);

const invoke = async (body) => {
  let status = 200, payload;
  const res = {
    headersSent: false,
    status(value) { status = value; return this; },
    json(value) { payload = value; return this; }
  };
  const handler = handlers.get('PATCH /api/note-shares/:token');
  assert.ok(handler, 'PATCH route must be mounted');
  await handler({ method: 'PATCH', path: '/api/note-shares/' + token, params: { token }, body, session: { user: { id: 1 } } }, res);
  return { status, payload };
};

async function main() {
  assert.equal(MIN_EXPIRY_SECONDS, 60);
  assert.equal(MAX_EXPIRY_SECONDS, 31536000);
  assert.throws(() => parseExpirySeconds(MAX_EXPIRY_SECONDS + 1), /Invalid expiry/);
  assert.throws(() => parseExpirySeconds(1), /Invalid expiry/);

  const initial = db.prepare('SELECT expires_at FROM note_shares WHERE token=?').get(token).expires_at;
  const tooLong = await invoke({ expiresIn: MAX_EXPIRY_SECONDS + 86400 });
  assert.equal(tooLong.status, 400, 'expiry beyond one year must be rejected');
  assert.equal(tooLong.payload.error, 'Invalid expiry');
  assert.equal(db.prepare('SELECT expires_at FROM note_shares WHERE token=?').get(token).expires_at, initial);

  const zero = await invoke({ expiresIn: 0 });
  assert.equal(zero.status, 400, 'zero expiry must be rejected');

  const valid = await invoke({ expiresIn: 3600 });
  assert.equal(valid.status, 200, 'ordinary expiry must still work');
  const updated = db.prepare('SELECT expires_at FROM note_shares WHERE token=?').get(token).expires_at;
  assert.ok(Date.parse(updated) - Date.now() > 3000000, 'valid expiry should be about an hour out');

  const cleared = await invoke({ expiresIn: null });
  assert.equal(cleared.status, 200);
  assert.equal(db.prepare('SELECT expires_at FROM note_shares WHERE token=?').get(token).expires_at, null);

  console.log('Note-share expiry validation tests passed: 1yr cap, 60s floor, valid update, clear.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  try { db.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});
