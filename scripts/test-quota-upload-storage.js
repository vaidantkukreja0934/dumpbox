'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const { createQuotaUploadStorage } = require('../backend/core/quota-upload-storage');
const { consumeQuotaReservation } = require('../backend/core/quota');

async function store(storage, req, originalname, chunks) {
  return new Promise((resolve, reject) => storage._handleFile(req, {
    originalname,
    stream: Readable.from(chunks)
  }, (error, info) => error ? reject(error) : resolve(info)));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-quota-storage-'));
const active = path.join(root, 'active');
fs.mkdirSync(active);
async function main() {
  const db = new Database(path.join(root, 'test.db'));
  configureConnection(db);
  try {
  runMigrations(db);
  db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)')
    .run('storage-test', 'test-hash', 'USER', 5);
  const storage = createQuotaUploadStorage({ db, root: active });
  const req = { session: { user: { id: 1 } }, res: new EventEmitter() };
  const file = await store(storage, req, '../kept-name.txt', [Buffer.from('four')]);
  assert.equal(file.size, 4);
  assert.equal(path.dirname(file.path), active);
  assert.equal(path.basename(file.path), file.filename);
  assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  assert.equal(db.prepare('SELECT bytes FROM quota_reservations WHERE id=?').get(file.quotaReservationId).bytes, 4);

  consumeQuotaReservation(db, file.quotaReservationId, 1, () => {
    db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id)
      VALUES(?,?,?,?,?,?,?)`).run('kept-name.txt', file.filename, file.size, 'text/plain', new Date().toISOString(), '', 1);
  });
  req.res.emit('finish');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quota_reservations').get().n, 0);
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'four');

  const rejectedReq = { session: { user: { id: 1 } }, res: new EventEmitter() };
  await assert.rejects(store(storage, rejectedReq, 'over-quota.txt', [Buffer.from('123456')]), error => error.status === 413);
  rejectedReq.res.emit('finish');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quota_reservations').get().n, 0);
  assert.equal(fs.readdirSync(active).length, 1, 'failed partial upload leaves no file behind');
  console.log('Quota upload-storage tests passed: incremental reservation, private file mode, commit, and over-quota cleanup.');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
