#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { buildDocx } = require('../backend/core/html-to-docx');

const ROOT = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const banned = ['better-sqlite3-session-store', 'html-to-docx', 'virtual-dom', 'error'];
assert.equal(pkg.license, 'MIT');
for (const name of banned) {
  assert.equal(pkg.dependencies?.[name], undefined, `${name} still a direct dependency`);
  assert.equal(lock.packages[`node_modules/${name}`], undefined, `${name} still installed`);
}

// Exercise the project-owned session store against a real SQLite database.
const authSource = fs.readFileSync(path.join(ROOT, 'backend/core/auth.js'), 'utf8');
assert.match(authSource, /name: 'connect\.sid'/);
const storePath = path.join(ROOT, 'backend/core/auth.js');
assert.ok(!authSource.includes("require('better-sqlite3-session-store')"));
const db = new Database(':memory:');
db.exec('CREATE TABLE IF NOT EXISTS sessions (sid TEXT NOT NULL PRIMARY KEY, sess JSON NOT NULL, expire TEXT NOT NULL)');
const client = { exec: sql => db.exec(sql), prepare: sql => db.prepare(sql) };
// Reuse the exact class by evaluating the module in a sandbox with express-session available.
const vm = require('node:vm');
const session = require('express-session');
const sandbox = { require, module: { exports: {} }, exports: {}, process, console, session,
  setInterval, clearInterval, Date, JSON };
vm.createContext(sandbox);
const classSource = authSource.slice(authSource.indexOf('const ONE_DAY_MS'), authSource.indexOf('const sessionStores'));
vm.runInContext(classSource + '\nmodule.exports = SQLiteStore;', sandbox);
const SQLiteStore = sandbox.module.exports;
const store = new SQLiteStore({ client, expired: { clear: true, intervalMs: 60000 } });
const asyncStore = callback => {
  const seen = [];
  return new Promise((resolve, reject) => {
    callback((err, value) => err ? reject(err) : resolve(value));
  });
};
(async () => {
  const sid = 'test-sid';
  await asyncStore(cb => store.set(sid, { cookie: { maxAge: 60000 }, user: 'alice' }, cb));
  assert.equal((await asyncStore(cb => store.get(sid, cb))).user, 'alice');
  assert.equal(await asyncStore(cb => store.length(cb)), 1);
  await asyncStore(cb => store.touch(sid, { cookie: { expires: new Date(Date.now() + 60000) } }, cb));
  await asyncStore(cb => store.destroy(sid, cb));
  assert.equal(await asyncStore(cb => store.get(sid, cb)), null);
  await asyncStore(cb => store.set(sid, { cookie: { maxAge: 60000 }, user: 'bob' }, cb));
  await asyncStore(cb => store.clear(cb));
  assert.equal(await asyncStore(cb => store.length(cb)), 0);
  clearInterval(store.expiryTimer);
  db.close();

  const docx = await buildDocx('<h1>Report</h1><p>Hello <strong>world</strong></p><ul><li>one</li></ul>');
  assert.equal(docx.subarray(0, 2).toString(), 'PK');
  assert.ok(docx.length > 1000);
  console.log('Licensing substitutions OK: MIT metadata, no removed deps, session store and DOCX export functional.');
})().catch(err => { console.error(err); process.exit(1); });
