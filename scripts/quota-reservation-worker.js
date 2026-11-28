'use strict';

const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { reserveUserQuota } = require('../backend/core/quota');

const [filename, userIdRaw, bytesRaw] = process.argv.slice(2);
const db = new Database(filename);
configureConnection(db);
try {
  const reservation = reserveUserQuota(db, Number(userIdRaw), Number(bytesRaw), { operation: 'test-race' });
  if (process.send) process.send({ ok: true, reservationId: reservation.id });
  else process.stdout.write(JSON.stringify({ ok: true, reservationId: reservation.id }));
} catch (error) {
  const result = { ok: false, status: error.status || null, message: error.message };
  if (process.send) process.send(result);
  else process.stdout.write(JSON.stringify(result));
  process.exitCode = error.status === 413 ? 0 : 1;
} finally {
  db.close();
}
