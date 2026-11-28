'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { migrations } = require('../backend/core/migrations');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-migration-race-'));
const filename = path.join(root, 'race.db');
const source = `
  const Database=require('better-sqlite3');
  const {runMigrations}=require('./backend/core/migrations');
  const db=new Database(process.argv[1]);
  db.pragma('busy_timeout=5000');
  db.pragma('foreign_keys=ON');
  runMigrations(db);
  db.close();
`;
function start() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', source, filename], { cwd: path.resolve(__dirname, '..') });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`Migration worker exited ${code}: ${output}`)));
  });
}

Promise.all([start(), start()]).then(() => {
  const db = new Database(filename, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), migrations.at(-1).version);
    assert.deepEqual(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version),
      Array.from({ length: migrations.at(-1).version + 1 }, (_value, version) => version));
    console.log('Migration concurrency test passed: two simultaneous starters applied each migration exactly once.');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}).catch(error => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  console.error(error);
  process.exitCode = 1;
});
