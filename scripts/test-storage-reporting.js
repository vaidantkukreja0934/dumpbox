'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');
const { configureConnection } = require('../backend/core/sqlite-config');
const { runMigrations } = require('../backend/core/migrations');
const systemDomain = require('../backend/core/system');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-storage-reporting-'));
  const db = new Database(path.join(root, 'reporting.db'));
  configureConnection(db);
  runMigrations(db);
  db.prepare('INSERT INTO users(id,username,password,role,quota_bytes) VALUES(1,?,?,?,?)')
    .run('owner', 'hash', 'USER', 1000);
  const now = Date.now();
  db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id)
    VALUES('a.bin','a.bin',10,'application/octet-stream',?,'',1)`).run(new Date(now).toISOString());
  db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,trashed_at)
    VALUES('b.bin','b.bin',20,'application/octet-stream',?,'',1,?)`).run(new Date(now).toISOString(), new Date(now).toISOString());
  db.prepare(`INSERT INTO storage_provider_usage(provider_id,path,user_id,size,updated_at)
    VALUES('p1','/mounted',1,30,?)`).run(new Date(now).toISOString());
  db.prepare(`INSERT INTO quota_reservations(id,user_id,operation,bytes,created_at,expires_at)
    VALUES('r1',1,'upload',40,?,?)`).run(now, now + 60000);

  const app = express();
  systemDomain({
    app,
    db,
    auth: (req, _res, next) => { req.authPrincipal = { user: { id: 1, role: 'USER' } }; next(); },
    admin: (_req, _res, next) => next(),
    ACTIVE: path.join(root, 'active'),
    ROOT: root,
    VERSION: 'test'
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;
    const response = await fetch(`http://127.0.0.1:${port}/api/storage`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.active.n, 10);
    assert.equal(body.trash.n, 20);
    assert.equal(body.provider.n, 30, 'provider usage must be reported');
    assert.equal(body.reserved.n, 40, 'live reservations must be reported');
  } finally {
    server.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('ST-04 storage reporting checks passed (active, trash, provider, reservations).');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
