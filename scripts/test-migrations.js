'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runMigrations, checksum, validateMigrationList, verifyMigrationState, migrations } = require('../backend/core/migrations');
const { configureConnection } = require('../backend/core/sqlite-config');
const { reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation, assertUserQuota } = require('../backend/core/quota');
const { createJobQueue, createMaintenanceHandlers, ensureMaintenanceJobs } = require('../backend/core/jobs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-migrations-'));
const filename = path.join(root, 'test.db');
const db = new Database(filename);
try {
  const config = configureConnection(db);
  assert.equal(config.journalMode, 'wal');
  assert.equal(config.foreignKeys, true);
  assert.equal(config.busyTimeoutMs, 5000);
  assert.equal(config.synchronous, 'FULL');
  assert.equal(config.walAutoCheckpointPages, 1000);
  assert.equal(db.pragma('synchronous', { simple: true }), 2, 'FULL synchronous mode is configured');
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, password TEXT NOT NULL);
    INSERT INTO users(username,password) VALUES ('preserved','hash-value');`);
  const backupDir = path.join(root, 'migration-backups');
  const first = runMigrations(db, undefined, { backupDir });
  assert.equal(first.version, migrations.at(-1).version);
  assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }],
    'fresh migration completes with a clean SQLite integrity check');
  assert.deepEqual(db.pragma('foreign_key_check'), [],
    'fresh migration completes without foreign-key violations');
  const backupFiles = fs.readdirSync(backupDir);
  const backupFile = backupFiles.find(name => name.endsWith('.db'));
  const backupManifest = JSON.parse(fs.readFileSync(path.join(backupDir, backupFiles.find(name => name.endsWith('.db.json'))), 'utf8'));
  assert.ok(backupFile, 'pending schema migration creates a verified database backup first');
  assert.equal(backupManifest.integrity, 'ok');
  assert.equal(backupManifest.counts.users, 1);
  const backupHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(backupDir, backupFile))).digest('hex');
  assert.equal(backupHash, backupManifest.sha256, 'backup manifest checksum matches the durable database copy');
  assert.equal(fs.statSync(path.join(backupDir, backupFile)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(backupDir, backupFiles.find(name => name.endsWith('.db.json')))).mode & 0o777, 0o600);
  assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
  const saved = new Database(path.join(backupDir, backupFile), { readonly: true });
  assert.equal(saved.prepare('SELECT COUNT(*) count FROM users').get().count, 1, 'pre-migration copy retains the existing user');
  saved.close();
  assert.equal(db.prepare('SELECT username,password FROM users WHERE id=1').get().username, 'preserved');
  assert.equal(runMigrations(db).version, migrations.at(-1).version, 'repeat execution is a no-op');
  assert.equal(db.prepare('SELECT COUNT(*) count FROM schema_migrations').get().count, migrations.at(-1).version + 1,
    'the legacy baseline and versioned migrations are recorded');
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='webdav_locks'").get().name,
    'webdav_locks', 'persistent WebDAV lock storage is installed');
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('webdav_locks') WHERE name='lock_null'").get(),
    'lock-null state is managed by a migration');
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('localdrop_rooms') WHERE name='audit_ref'").get(),
    'LocalDrop records have a secret-independent audit reference');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='storage_provider_grants'").get(),
    'storage provider grants are managed by a versioned migration');
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('storage_provider_grants') WHERE name='path_prefix'").get());
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='storage_provider_trash'").get(),
    'storage provider Trash recovery records are managed by a versioned migration');
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='storage_provider_trash'").get().sql.includes('ON DELETE RESTRICT'), true,
    'accounts with provider Trash cannot be deleted while their external files remain staged');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='change_events'").get(),
    'per-user change events are stored in the versioned schema');
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('change_events') WHERE name='event_type'").get());
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='upload_sessions'").get(),
    'resumable upload sessions are versioned');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='upload_parts'").get(),
    'resumable upload parts are versioned');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='localdrop_rate_limits'").get(),
    'LocalDrop authenticated request budgets are versioned');
  assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='localdrop_messages'").get().sql,
    /AUTOINCREMENT/i, 'LocalDrop message cursors do not reuse IDs after queue cleanup');
  assert.ok(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='upload_parts'").get().sql.includes('REFERENCES upload_sessions'),
    'upload parts are foreign-key owned by their session');
  db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('provider-grant-cascade','hash','USER',1,1000,'2026-01-01')`).run();
  const grantOwner = db.prepare("SELECT id FROM users WHERE username='provider-grant-cascade'").get().id;
  db.prepare(`INSERT INTO storage_provider_grants(provider_id,user_id,permission,path_prefix,created_at)
    VALUES('host-path-test',?,'read','documents','2026-01-01')`).run(grantOwner);
  db.prepare(`INSERT INTO storage_provider_grants(provider_id,user_id,permission,path_prefix,created_at)
    VALUES('host-path-test',?,'write','other','2026-01-01')`).run(grantOwner);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM storage_provider_grants WHERE user_id=? AND permission='write'")
    .get(grantOwner).count, 1, 'the latest schema represents explicit write grants');
  db.prepare('DELETE FROM users WHERE id=?').run(grantOwner);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM storage_provider_grants WHERE user_id=?').get(grantOwner).count, 0,
    'deleting a user cascades its provider grants');
  assert.match(checksum(migrations[0]), /^[a-f0-9]{64}$/);

  const historicalV5 = new Database(':memory:');
  historicalV5.exec("CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT UNIQUE,password TEXT NOT NULL);");
  runMigrations(historicalV5, migrations.slice(0, 5));
  historicalV5.exec(`
    ALTER TABLE quota_reservations RENAME TO quota_reservations_current;
    CREATE TABLE quota_reservations(reservation_id TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reserved_bytes INTEGER NOT NULL CHECK(reserved_bytes>=0),operation TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);
    DROP TABLE quota_reservations_current;
    ALTER TABLE background_jobs RENAME TO background_jobs_current;
    CREATE TABLE background_jobs(job_id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK(state IN ('queued','processing','succeeded','failed','cancelled')),attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,run_at INTEGER NOT NULL,lease_owner TEXT,lease_until INTEGER,unique_key TEXT,
      last_error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,finished_at INTEGER);
    DROP TABLE background_jobs_current;
    DROP TABLE localdrop_messages;
    DROP TABLE localdrop_rooms;
    CREATE TABLE request_budgets(bucket TEXT PRIMARY KEY,window_started_at INTEGER NOT NULL,request_count INTEGER NOT NULL DEFAULT 0,blocked_until INTEGER);
    CREATE TABLE localdrop_sessions(id INTEGER PRIMARY KEY,code TEXT NOT NULL UNIQUE,host_peer_id TEXT NOT NULL,guest_peer_id TEXT,
      host_token_hash TEXT NOT NULL UNIQUE,guest_token_hash TEXT UNIQUE,created_at INTEGER NOT NULL,last_activity INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,closed_at INTEGER);
    CREATE TABLE localdrop_messages(id INTEGER PRIMARY KEY,session_id INTEGER NOT NULL REFERENCES localdrop_sessions(id) ON DELETE CASCADE,
      sender_peer_id TEXT NOT NULL,recipient_peer_id TEXT NOT NULL,type TEXT NOT NULL,data_json TEXT NOT NULL,created_at INTEGER NOT NULL);
    INSERT INTO users(id,username,password) VALUES(1,'historical-v5','hash');
    INSERT INTO quota_reservations VALUES('reservation-1',1,64,'upload',10,9999999999999);
    INSERT INTO background_jobs(job_id,kind,payload_json,state,attempts,max_attempts,run_at,unique_key,created_at,updated_at)
      VALUES('old-job-1','cleanup','{"preserved":true}','queued',0,5,20,'cleanup-key',10,11);
    INSERT INTO background_jobs(job_id,kind,payload_json,state,attempts,max_attempts,run_at,created_at,updated_at,finished_at)
      VALUES('old-job-2','cleanup','{}','succeeded',1,5,20,10,12,12);
    INSERT INTO localdrop_sessions VALUES(1,'ROOM01','host','guest','host-hash','guest-hash',10,11,9999999999999,NULL);
    INSERT INTO localdrop_messages VALUES(1,1,'host','guest','offer','{"sdp":"kept"}',11);
  `);
  historicalV5.prepare('UPDATE schema_migrations SET name=?,checksum=? WHERE version=?').run(
    'atomic_quota_reservations','8543dc51f2820e9a1ec0d0ee84b95225070741be3cf10f1ef1f339897fe4b7ba',3);
  historicalV5.prepare('UPDATE schema_migrations SET name=?,checksum=? WHERE version=?').run(
    'durable_background_jobs','de856241d2a06cc2f811be7a93a00d2431d747491211803f55869d063eb47477',4);
  historicalV5.prepare('UPDATE schema_migrations SET name=?,checksum=? WHERE version=?').run(
    'durable_localdrop_and_request_budgets','bb805a0ffde09c42f2dca05b398583507fe29ad7d6be84ca94619919eab2230a',5);
  assert.equal(runMigrations(historicalV5).version, migrations.at(-1).version,
    'the recognized historical v5 schema upgrades through the current supported version');
  assert.equal(verifyMigrationState(historicalV5), migrations.at(-1).version,
    'the migrated historical ledger remains verifiable with its pinned original checksums');
  assert.deepEqual(historicalV5.prepare('SELECT id,user_id,bytes,operation FROM quota_reservations').get(),
    { id: 'reservation-1', user_id: 1, bytes: 64, operation: 'upload' }, 'quota reservation data survives lineage conversion');
  assert.deepEqual(historicalV5.prepare('SELECT type,status,dedupe_key,payload_json FROM background_jobs WHERE id=1').get(),
    { type: 'cleanup', status: 'pending', dedupe_key: 'cleanup-key', payload_json: '{"preserved":true}' },
    'queued background-job identity data and payload semantics survive lineage conversion');
  assert.equal(historicalV5.prepare("SELECT count(*) n FROM background_jobs WHERE status='succeeded'").get().n, 1,
    'completed historical jobs remain completed');
  assert.equal(historicalV5.prepare('SELECT code,host_peer_id,guest_peer_id FROM localdrop_rooms').get().code, 'ROOM01',
    'LocalDrop session becomes a compatible room');
  assert.equal(historicalV5.prepare('SELECT room_code,message_type,data_json FROM localdrop_messages').get().data_json,
    '{"sdp":"kept"}', 'LocalDrop signaling payloads survive lineage conversion');
  assert.deepEqual(historicalV5.pragma('foreign_key_check'), [], 'lineage conversion preserves foreign-key integrity');
  historicalV5.close();

  const legacyV0 = new Database(':memory:');
  legacyV0.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT UNIQUE,password TEXT NOT NULL);
    CREATE TABLE files(id INTEGER PRIMARY KEY,original_name TEXT NOT NULL,stored_name TEXT NOT NULL,
      size INTEGER NOT NULL,mime TEXT,created_at TEXT NOT NULL,trashed_at TEXT,folder TEXT DEFAULT 'All Files',
      user_id INTEGER REFERENCES users(id));
    CREATE TABLE folders(id INTEGER PRIMARY KEY,name TEXT NOT NULL,path TEXT UNIQUE,
      created_at TEXT NOT NULL,user_id INTEGER REFERENCES users(id));
    CREATE TABLE shares(id INTEGER PRIMARY KEY,token TEXT UNIQUE NOT NULL,file_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,expires_at TEXT,password_hash TEXT,max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,one_time INTEGER NOT NULL DEFAULT 0,revoked_at TEXT,
      FOREIGN KEY(file_id) REFERENCES files(id));
    CREATE TABLE folder_shares(id INTEGER PRIMARY KEY,token TEXT UNIQUE NOT NULL,folder_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,expires_at TEXT,password_hash TEXT,max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,one_time INTEGER NOT NULL DEFAULT 0,revoked_at TEXT,
      FOREIGN KEY(folder_id) REFERENCES folders(id));
    CREATE TABLE share_bundles(id INTEGER PRIMARY KEY,token TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL,
      expires_at TEXT,password_hash TEXT,max_downloads INTEGER,download_count INTEGER NOT NULL DEFAULT 0,
      one_time INTEGER NOT NULL DEFAULT 0,revoked_at TEXT);
    CREATE TABLE share_bundle_items(id INTEGER PRIMARY KEY,bundle_id INTEGER NOT NULL,item_type TEXT NOT NULL,
      file_id INTEGER,folder_id INTEGER,FOREIGN KEY(bundle_id) REFERENCES share_bundles(id),
      FOREIGN KEY(file_id) REFERENCES files(id),FOREIGN KEY(folder_id) REFERENCES folders(id));
    CREATE TABLE drop_rooms(id INTEGER PRIMARY KEY,code TEXT UNIQUE NOT NULL,created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL,expires_at TEXT NOT NULL,FOREIGN KEY(created_by) REFERENCES users(id));
    CREATE TABLE drop_room_files(id INTEGER PRIMARY KEY,room_id INTEGER NOT NULL,original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,size INTEGER NOT NULL,mime TEXT,created_at TEXT NOT NULL,
      FOREIGN KEY(room_id) REFERENCES drop_rooms(id) ON DELETE CASCADE);
    INSERT INTO users(id,username,password) VALUES(1,'legacy-owner','legacy-hash');
    INSERT INTO files(id,original_name,stored_name,size,mime,created_at,folder,user_id)
      VALUES(10,'legacy.txt','stored-legacy.txt',17,'text/plain','2020-01-01','Docs',1);
    INSERT INTO folders(id,name,path,created_at,user_id) VALUES(20,'Docs','Docs','2020-01-01',1);
    INSERT INTO shares(id,token,file_id,created_at) VALUES(30,'legacy-share-token',10,'2020-01-01');
    INSERT INTO folder_shares(id,token,folder_id,created_at) VALUES(31,'legacy-folder-token',20,'2020-01-01');
    INSERT INTO share_bundles(id,token,created_at) VALUES(32,'legacy-bundle-token','2020-01-01');
    INSERT INTO share_bundle_items(id,bundle_id,item_type,file_id) VALUES(33,32,'file',10);
    INSERT INTO drop_rooms(id,code,created_by,created_at,expires_at)
      VALUES(40,'LEGACY1',1,'2020-01-01','2099-01-01');
    INSERT INTO drop_room_files(id,room_id,original_name,stored_name,size,mime,created_at)
      VALUES(41,40,'room.txt','room-stored.txt',12,'text/plain','2020-01-01');
  `);
  const legacyResult = runMigrations(legacyV0);
  assert.equal(legacyResult.version, migrations.at(-1).version, 'the pre-ledger schema upgrades through the latest supported version');
  assert.deepEqual(legacyV0.pragma('integrity_check'), [{ integrity_check: 'ok' }],
    'v0 adoption completes with a clean SQLite integrity check');
  assert.equal(legacyV0.prepare('SELECT username,role,enabled FROM users WHERE id=1').get().role, 'USER');
  assert.equal(legacyV0.prepare('SELECT original_name,stored_name,size,user_id FROM files WHERE id=10').get().stored_name,
    'stored-legacy.txt', 'legacy file data and its identity survive baseline adoption');
  assert.equal(legacyV0.prepare('SELECT path,user_id FROM folders WHERE id=20').get().path, 'Docs',
    'folder table rebuild preserves path and owner');
  assert.ok(legacyV0.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_folders_user_path'").get(),
    'legacy global folder-path uniqueness is replaced by the owner-scoped index');
  assert.equal(legacyV0.prepare('SELECT file_id FROM shares WHERE id=30').get().file_id, 10);
  assert.equal(legacyV0.prepare('SELECT folder_id FROM folder_shares WHERE id=31').get().folder_id, 20);
  assert.equal(legacyV0.prepare('SELECT user_id FROM share_bundles WHERE id=32').get().user_id, null);
  assert.equal(legacyV0.prepare('SELECT file_id FROM share_bundle_items WHERE id=33').get().file_id, 10);
  assert.equal(legacyV0.prepare('SELECT created_by FROM drop_rooms WHERE id=40').get().created_by, 1);
  assert.equal(legacyV0.prepare('SELECT room_id FROM drop_room_files WHERE id=41').get().room_id, 40);
  assert.deepEqual(legacyV0.pragma('foreign_key_check'), [], 'legacy adoption leaves no foreign-key violations');
  assert.equal(runMigrations(legacyV0).version, migrations.at(-1).version, 'adopted legacy schema supports safe repeat execution');
  legacyV0.close();

  const missingLedger = new Database(':memory:');
  runMigrations(missingLedger);
  missingLedger.prepare('DELETE FROM schema_migrations WHERE version=7').run();
  assert.throws(() => runMigrations(missingLedger), /ledger is missing version 7/,
    'a missing applied version is rejected before migration execution');
  missingLedger.close();

  const modifiedLedger = new Database(':memory:');
  runMigrations(modifiedLedger);
  modifiedLedger.prepare("UPDATE schema_migrations SET checksum=? WHERE version=0").run('0'.repeat(64));
  assert.throws(() => runMigrations(modifiedLedger), /integrity failure at version 0/,
    'the adopted v0 baseline checksum is verified on every startup');
  modifiedLedger.close();

  const aheadLedger = new Database(':memory:');
  runMigrations(aheadLedger, migrations.slice(0, 13));
  // Match the next valid migration's version so validation reaches the
  // ledger-vs-user_version consistency check before rejecting the extra row.
  aheadLedger.prepare('INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES(14,?,?,?)')
    .run('resumable_upload_sessions', checksum(migrations[13]), new Date().toISOString());
  assert.throws(() => runMigrations(aheadLedger), /ledger is ahead of schema version 13/,
    'an ahead-of-schema migration ledger is rejected');
  aheadLedger.close();

  const lostLedger = new Database(':memory:');
  runMigrations(lostLedger);
  lostLedger.exec('DROP TABLE schema_migrations');
  assert.throws(() => runMigrations(lostLedger), /has no migration ledger/,
    'a versioned schema with a missing ledger requires manual recovery');
  lostLedger.close();

  const scopeUpgrade = new Database(':memory:');
  runMigrations(scopeUpgrade, migrations.slice(0, 9));
  scopeUpgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('scope-upgrade','hash','USER',1,53687091200,'2026-01-01')`).run();
  const legacyUser = scopeUpgrade.prepare("SELECT id FROM users WHERE username='scope-upgrade'").get();
  scopeUpgrade.prepare(`INSERT INTO device_credentials(user_id,device_name,token_hash,scopes,created_at)
    VALUES(?,?,?,?,?)`).run(legacyUser.id, 'old broad token', 'preserved-hash', '["user"]', '2026-01-01');
  const interruptedScopeMigration = migrations.map(migration => migration.version === 10
    ? { ...migration, up(db) {
      db.prepare('UPDATE device_credentials SET scopes=?').run('["files:read"]');
      throw new Error('simulated scope migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(scopeUpgrade, interruptedScopeMigration), /simulated scope migration interruption/);
  assert.equal(scopeUpgrade.pragma('user_version', { simple: true }), 9,
    'an interrupted scope migration leaves the previous schema version recorded');
  assert.equal(scopeUpgrade.prepare('SELECT scopes FROM device_credentials').get().scopes, '["user"]',
    'scope migration writes roll back atomically after interruption');
  assert.equal(runMigrations(scopeUpgrade).version, migrations.at(-1).version);
  assert.equal(scopeUpgrade.prepare('SELECT token_hash FROM device_credentials').get().token_hash, 'preserved-hash');
  assert.equal(scopeUpgrade.prepare('SELECT scopes FROM device_credentials').get().scopes,
    '["files:read","files:write","profile:read"]', 'migration narrows old broad device permissions without revoking the credential');
  scopeUpgrade.close();

  const lockNullUpgrade = new Database(':memory:');
  runMigrations(lockNullUpgrade, migrations.slice(0, 10));
  lockNullUpgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('lock-upgrade','hash','USER',1,53687091200,'2026-01-01')`).run();
  const lockOwner = lockNullUpgrade.prepare("SELECT id FROM users WHERE username='lock-upgrade'").get();
  lockNullUpgrade.prepare(`INSERT INTO webdav_locks(user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at)
    VALUES(?,? ,?,'exclusive','0','',?,?)`).run(lockOwner.id, 'preserved.txt', 'preserved-token-hash', 100, 200);
  const interruptedLockNullMigration = migrations.map(migration => migration.version === 11
    ? { ...migration, sql: undefined, up(db) {
      db.exec('ALTER TABLE webdav_locks ADD COLUMN lock_null INTEGER NOT NULL DEFAULT 0 CHECK(lock_null IN (0,1))');
      throw new Error('simulated lock-null migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(lockNullUpgrade, interruptedLockNullMigration), /simulated lock-null migration interruption/);
  assert.equal(lockNullUpgrade.pragma('user_version', { simple: true }), 10,
    'interrupted lock-null migration leaves the old version recorded');
  assert.equal(lockNullUpgrade.prepare("SELECT name FROM pragma_table_info('webdav_locks') WHERE name='lock_null'").get(), undefined,
    'interrupted lock-null migration rolls schema change back');
  assert.equal(runMigrations(lockNullUpgrade).version, migrations.at(-1).version, 'lock-null migration can safely retry and continue through the current schema');
  assert.equal(lockNullUpgrade.prepare("SELECT name FROM pragma_table_info('webdav_locks') WHERE name='lock_null'").get().name, 'lock_null');
  assert.equal(lockNullUpgrade.prepare("SELECT lock_null FROM webdav_locks WHERE token_hash='preserved-token-hash'").get().lock_null, 0,
    'existing WebDAV lock rows are preserved as materialized resources');
  lockNullUpgrade.close();

  const providerGrantUpgrade = new Database(':memory:');
  runMigrations(providerGrantUpgrade, migrations.slice(0, 11));
  const interruptedProviderGrantMigration = migrations.map(migration => migration.version === 12
    ? { ...migration, sql: undefined, up(db) {
      db.exec(`CREATE TABLE storage_provider_grants(id INTEGER PRIMARY KEY,provider_id TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id),permission TEXT NOT NULL,path_prefix TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id),created_at TEXT NOT NULL,UNIQUE(provider_id,user_id,path_prefix))`);
      throw new Error('simulated provider grant migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(providerGrantUpgrade, interruptedProviderGrantMigration), /simulated provider grant migration interruption/);
  assert.equal(providerGrantUpgrade.pragma('user_version', { simple: true }), 11);
  assert.equal(providerGrantUpgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_provider_grants'").get(), undefined,
    'interrupted provider grant migration rolls back its schema change');
  assert.equal(runMigrations(providerGrantUpgrade).version, migrations.at(-1).version, 'provider grant migration retries safely');
  providerGrantUpgrade.close();

  const eventJournalUpgrade = new Database(':memory:');
  runMigrations(eventJournalUpgrade, migrations.slice(0, 12));
  const interruptedEventJournalMigration = migrations.map(migration => migration.version === 13
    ? { ...migration, sql: undefined, up(db) {
      db.exec(`CREATE TABLE change_events(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,created_at TEXT NOT NULL)`);
      throw new Error('simulated event journal migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(eventJournalUpgrade, interruptedEventJournalMigration), /simulated event journal migration interruption/);
  assert.equal(eventJournalUpgrade.pragma('user_version', { simple: true }), 12,
    'interrupted change journal migration leaves the previous schema version recorded');
  assert.equal(eventJournalUpgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='change_events'").get(), undefined,
    'interrupted change journal migration rolls back its schema change');
  assert.equal(runMigrations(eventJournalUpgrade).version, migrations.at(-1).version,
    'change journal migration can retry without resetting the database');
  eventJournalUpgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('event-owner','hash','USER',1,1024,'2026-01-01')`).run();
  const eventOwner = eventJournalUpgrade.prepare("SELECT id FROM users WHERE username='event-owner'").get().id;
  eventJournalUpgrade.prepare('INSERT INTO change_events(user_id,event_type,created_at) VALUES(?,?,?)')
    .run(eventOwner, 'files', '2026-01-01T00:00:00.000Z');
  eventJournalUpgrade.prepare('DELETE FROM users WHERE id=?').run(eventOwner);
  assert.equal(eventJournalUpgrade.prepare('SELECT COUNT(*) AS count FROM change_events WHERE user_id=?').get(eventOwner).count, 0,
    'deleting an account removes its private event history');
  eventJournalUpgrade.close();

  const resumableUpgrade = new Database(':memory:');
  runMigrations(resumableUpgrade, migrations.slice(0, 13));
  const interruptedResumableMigration = migrations.map(migration => migration.version === 14
    ? { ...migration, sql: undefined, up(db) {
      db.exec('CREATE TABLE interrupted_resumable_schema(id INTEGER PRIMARY KEY)');
      throw new Error('simulated resumable upload migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(resumableUpgrade, interruptedResumableMigration), /simulated resumable upload migration interruption/);
  assert.equal(resumableUpgrade.pragma('user_version', { simple: true }), 13,
    'interrupted resumable upload migration keeps the previous version');
  assert.equal(resumableUpgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='interrupted_resumable_schema'").get(), undefined,
    'interrupted resumable upload migration rolls back all DDL');
  assert.equal(runMigrations(resumableUpgrade).version, migrations.at(-1).version,
    'resumable upload migration can retry without resetting the database');
  assert.equal(resumableUpgrade.pragma('foreign_keys', { simple: true }), 1);
  resumableUpgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('resumable-owner','hash','USER',1,1024,'2026-01-01')`).run();
  const resumableOwner = resumableUpgrade.prepare("SELECT id FROM users WHERE username='resumable-owner'").get().id;
  resumableUpgrade.prepare(`INSERT INTO upload_sessions(id,user_id,name,size,created_at,expires_at)
    VALUES('upl_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',?,'chunk.bin',1,1,2)`).run(resumableOwner);
  resumableUpgrade.prepare(`INSERT INTO upload_parts(upload_id,part_number,stored_name,size,sha256,created_at)
    VALUES('upl_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',0,'part-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bin',1,?,1)`).run('a'.repeat(64));
  resumableUpgrade.prepare('DELETE FROM upload_sessions WHERE id=?').run('upl_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(resumableUpgrade.prepare('SELECT COUNT(*) count FROM upload_parts').get().count, 0,
    'deleting an upload session cascades its part ledger');
  resumableUpgrade.close();

  const localdropBudgetUpgrade = new Database(':memory:');
  runMigrations(localdropBudgetUpgrade, migrations.slice(0, 14));
  const interruptedLocaldropBudgetMigration = migrations.map(migration => migration.version === 15
    ? { ...migration, sql: undefined, up(db) {
      db.exec(`CREATE TABLE localdrop_rate_limits(token_hash TEXT NOT NULL,endpoint TEXT NOT NULL,
        window_started_at INTEGER NOT NULL,request_count INTEGER NOT NULL,PRIMARY KEY(token_hash,endpoint))`);
      throw new Error('simulated LocalDrop request budget migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(localdropBudgetUpgrade, interruptedLocaldropBudgetMigration), /simulated LocalDrop request budget migration interruption/);
  assert.equal(localdropBudgetUpgrade.pragma('user_version', { simple: true }), 14,
    'interrupted LocalDrop budget migration keeps the previous schema version');
  assert.equal(localdropBudgetUpgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='localdrop_rate_limits'").get(), undefined,
    'interrupted LocalDrop budget migration rolls back its schema');
  assert.equal(runMigrations(localdropBudgetUpgrade).version, migrations.at(-1).version,
    'LocalDrop request budget migration can retry without resetting the database');
  assert.throws(() => localdropBudgetUpgrade.prepare(`INSERT INTO localdrop_rate_limits
    (token_hash,endpoint,window_started_at,request_count) VALUES(?,?,?,?)`).run('bad','poll',1,0),
  /CHECK constraint failed/, 'LocalDrop budgets reject invalid token hashes and empty counters');
  localdropBudgetUpgrade.close();

  const lockScopeUpgrade = new Database(':memory:');
  runMigrations(lockScopeUpgrade, migrations.slice(0, 15));
  lockScopeUpgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('lock-scope-upgrade','hash','USER',1,53687091200,'2026-01-01')`).run();
  const lockScopeOwner = lockScopeUpgrade.prepare("SELECT id FROM users WHERE username='lock-scope-upgrade'").get();
  lockScopeUpgrade.prepare(`INSERT INTO webdav_locks(user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null)
    VALUES(?,? ,?,'exclusive','infinity','preserved owner',100,200,1)`)
    .run(lockScopeOwner.id, 'preserved/path', 'preserved-scope-token');
  const lockScopeMigration = migrations.find(migration => migration.version === 16);
  const interruptedLockScopeMigration = migrations.map(migration => migration.version === 16
    ? { ...migration, up(db) {
      lockScopeMigration.up(db);
      throw new Error('simulated shared-lock scope migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(lockScopeUpgrade, interruptedLockScopeMigration), /simulated shared-lock scope migration interruption/);
  assert.equal(lockScopeUpgrade.pragma('user_version', { simple: true }), 15,
    'interrupted shared-lock migration retains the prior schema version');
  assert.equal(lockScopeUpgrade.prepare("SELECT scope,owner,lock_null FROM webdav_locks WHERE token_hash='preserved-scope-token'").get().scope,
    'exclusive', 'interrupted table rebuild preserves the old lock row');
  assert.doesNotMatch(lockScopeUpgrade.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='webdav_locks'").get().sql,
    /'shared'/, 'interrupted lock migration rolls back its widened constraint');
  assert.equal(runMigrations(lockScopeUpgrade).version, migrations.at(-1).version,
    'shared-lock migration retries safely after a transactional interruption');
  assert.deepEqual(lockScopeUpgrade.prepare("SELECT id,user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null FROM webdav_locks WHERE token_hash='preserved-scope-token'").get(), {
    id: 1, user_id: lockScopeOwner.id, root_path: 'preserved/path', token_hash: 'preserved-scope-token',
    scope: 'exclusive', depth: 'infinity', owner: 'preserved owner', created_at: 100, expires_at: 200, lock_null: 1
  }, 'successful table rebuild preserves every stored lock field');
  lockScopeUpgrade.prepare(`INSERT INTO webdav_locks(user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null)
    VALUES(?,? ,?,'shared','0','',100,200,0)`)
    .run(lockScopeOwner.id, 'shared/path', 'shared-scope-token');
  assert.throws(() => lockScopeUpgrade.prepare(`INSERT INTO webdav_locks(user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null)
    VALUES(?,? ,?,'invalid','0','',100,200,0)`)
    .run(lockScopeOwner.id, 'invalid/path', 'invalid-scope-token'), /CHECK constraint failed/,
  'lock scope remains constrained to supported values');
  assert.deepEqual(lockScopeUpgrade.pragma('foreign_key_check'), [], 'rebuilt lock table retains its user foreign key');
  assert.ok(lockScopeUpgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_webdav_locks_user_path'").get(),
    'rebuilt lock table restores its path index');
  lockScopeUpgrade.close();

  const encryptedLockUpgrade = new Database(':memory:');
  runMigrations(encryptedLockUpgrade, migrations.slice(0, 16));
  encryptedLockUpgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('encrypted-lock-upgrade','hash','USER',1,53687091200,'2026-01-01')`).run();
  const encryptedLockOwner = encryptedLockUpgrade.prepare("SELECT id FROM users WHERE username='encrypted-lock-upgrade'").get();
  encryptedLockUpgrade.prepare(`INSERT INTO webdav_locks(user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null)
    VALUES(?,? ,?,'shared','0','preserved lock',100,200,0)`)
    .run(encryptedLockOwner.id, 'encrypted/path', 'preserved-encrypted-token-hash');
  const encryptedLockMigration = migrations.find(migration => migration.version === 17);
  const interruptedEncryptedLockMigration = migrations.map(migration => migration.version === 17
    ? { ...migration, sql: undefined, up(db) {
      db.exec(encryptedLockMigration.sql);
      throw new Error('simulated encrypted lock-token migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(encryptedLockUpgrade, interruptedEncryptedLockMigration), /simulated encrypted lock-token migration interruption/);
  assert.equal(encryptedLockUpgrade.pragma('user_version', { simple: true }), 16,
    'an interrupted lock-token migration preserves the prior schema version');
  assert.equal(encryptedLockUpgrade.prepare("SELECT name FROM pragma_table_info('webdav_locks') WHERE name='token_ciphertext'").get(), undefined,
    'an interrupted lock-token migration rolls back its column addition');
  assert.equal(runMigrations(encryptedLockUpgrade).version, migrations.at(-1).version,
    'lock-token ciphertext migration retries successfully');
  assert.equal(encryptedLockUpgrade.prepare("SELECT token_ciphertext FROM webdav_locks WHERE token_hash='preserved-encrypted-token-hash'").get().token_ciphertext,
    null, 'legacy lock hashes remain preserved without inventing recoverable token material');
  encryptedLockUpgrade.close();

  const jobResultUpgrade = new Database(':memory:');
  runMigrations(jobResultUpgrade, migrations.slice(0, 17));
  const preexistingJobId = createJobQueue(jobResultUpgrade).enqueue('migration.result.fixture', { retained: true });
  const jobResultMigration = migrations.find(migration => migration.version === 18);
  const interruptedJobResultMigration = migrations.map(migration => migration.version === 18
    ? { ...migration, sql: undefined, up(db) {
      db.exec(jobResultMigration.sql);
      throw new Error('simulated background-job result migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(jobResultUpgrade, interruptedJobResultMigration), /simulated background-job result migration interruption/);
  assert.equal(jobResultUpgrade.pragma('user_version', { simple: true }), 17,
    'an interrupted job-result migration preserves the previous schema version');
  assert.equal(jobResultUpgrade.prepare("SELECT name FROM pragma_table_info('background_jobs') WHERE name='result_json'").get(), undefined,
    'an interrupted job-result migration rolls back its new result column');
  assert.equal(jobResultUpgrade.prepare('SELECT payload_json FROM background_jobs WHERE id=?').get(preexistingJobId).payload_json,
    '{"retained":true}', 'preexisting queued job payload survives the interrupted migration');
  assert.equal(runMigrations(jobResultUpgrade).version, migrations.at(-1).version, 'job-result migration retries without losing queued work');
  assert.equal(jobResultUpgrade.prepare('SELECT result_json FROM background_jobs WHERE id=?').get(preexistingJobId).result_json,
    null, 'previous jobs migrate with an empty result');
  jobResultUpgrade.close();

  const jobCancellationUpgrade = new Database(':memory:');
  runMigrations(jobCancellationUpgrade, migrations.slice(0, 18));
  const runningJobId = Number(jobCancellationUpgrade.prepare(`INSERT INTO background_jobs
    (type,payload_json,status,attempts,max_attempts,available_at,lease_owner,lease_until,created_at,updated_at)
    VALUES('migration.cancel.fixture','{}','running',1,5,?,'worker-a',?,?,?)`)
    .run(Date.now(), Date.now() + 60_000, Date.now(), Date.now()).lastInsertRowid);
  const jobCancellationMigration = migrations.find(migration => migration.version === 19);
  const interruptedJobCancellationMigration = migrations.map(migration => migration.version === 19
    ? { ...migration, sql: undefined, up(db) {
      db.exec(jobCancellationMigration.sql);
      throw new Error('simulated job-cancellation migration interruption');
    } }
    : migration);
  assert.throws(() => runMigrations(jobCancellationUpgrade, interruptedJobCancellationMigration), /simulated job-cancellation migration interruption/);
  assert.equal(jobCancellationUpgrade.pragma('user_version', { simple: true }), 18,
    'an interrupted job-cancellation migration preserves the prior schema version');
  assert.equal(jobCancellationUpgrade.prepare("SELECT name FROM pragma_table_info('background_jobs') WHERE name='cancel_requested_at'").get(), undefined,
    'an interrupted job-cancellation migration rolls back its new column');
  assert.equal(jobCancellationUpgrade.prepare('SELECT status,lease_owner FROM background_jobs WHERE id=?').get(runningJobId).lease_owner,
    'worker-a', 'an interrupted cancellation migration preserves existing running jobs');
  assert.equal(runMigrations(jobCancellationUpgrade).version, migrations.at(-1).version,
    'job-cancellation migration can retry and reach the latest schema');
  assert.equal(jobCancellationUpgrade.prepare('SELECT cancel_requested_at FROM background_jobs WHERE id=?').get(runningJobId).cancel_requested_at,
    null, 'existing jobs begin with no cancellation request');
  jobCancellationUpgrade.close();

  const providerGrantV20Upgrade = new Database(':memory:');
  runMigrations(providerGrantV20Upgrade, migrations.slice(0, 19));
  const providerUserId = Number(providerGrantV20Upgrade.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
    VALUES('provider-upgrade','hash','USER',1,1000,'2026-01-01')`).run().lastInsertRowid);
  providerGrantV20Upgrade.prepare(`INSERT INTO storage_provider_grants(provider_id,user_id,permission,path_prefix,created_at)
    VALUES('host-path-fixture',?,'read','existing','2026-01-01')`).run(providerUserId);
  const writeGrantMigration = migrations.find(migration => migration.version === 20);
  const interruptedWriteGrant = migrations.map(migration => migration.version === 20
    ? { ...migration, sql: undefined, up(db) { db.exec(writeGrantMigration.sql); throw new Error('simulated provider-grant migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(providerGrantV20Upgrade, interruptedWriteGrant), /simulated provider-grant migration interruption/);
  assert.equal(providerGrantV20Upgrade.pragma('user_version', { simple: true }), 19);
  assert.deepEqual(providerGrantV20Upgrade.prepare('SELECT permission,path_prefix FROM storage_provider_grants').all(),
    [{ permission: 'read', path_prefix: 'existing' }], 'interrupted grant migration preserves existing read access');
  assert.throws(() => providerGrantV20Upgrade.prepare(`INSERT INTO storage_provider_grants(provider_id,user_id,permission,path_prefix,created_at)
    VALUES('host-path-fixture',?,'write','new','2026-01-01')`).run(providerUserId), /CHECK constraint failed/,
  'the old grant schema rejects writes until its migration commits');
  assert.equal(runMigrations(providerGrantV20Upgrade).version, migrations.at(-1).version);
  providerGrantV20Upgrade.prepare(`INSERT INTO storage_provider_grants(provider_id,user_id,permission,path_prefix,created_at)
    VALUES('host-path-fixture',?,'write','new','2026-01-01')`).run(providerUserId);
  assert.equal(providerGrantV20Upgrade.prepare('SELECT COUNT(*) AS count FROM storage_provider_grants WHERE permission=\'write\'').get().count, 1);
  assert.deepEqual(providerGrantV20Upgrade.pragma('foreign_key_check'), []);
  providerGrantV20Upgrade.close();

  const providerTrashV21Upgrade = new Database(':memory:');
  runMigrations(providerTrashV21Upgrade, migrations.slice(0, 20));
  const trashJournalMigration = migrations.find(migration => migration.version === 21);
  const interruptedProviderTrash = migrations.map(migration => migration.version === 21
    ? { ...migration, sql: undefined, up(database) { database.exec(trashJournalMigration.sql); throw new Error('simulated provider-Trash migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(providerTrashV21Upgrade, interruptedProviderTrash), /simulated provider-Trash migration interruption/);
  assert.equal(providerTrashV21Upgrade.pragma('user_version', { simple: true }), 20,
    'an interrupted provider-Trash migration preserves the previous schema version');
  assert.equal(providerTrashV21Upgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_provider_trash'").get(), undefined,
    'an interrupted provider-Trash migration rolls back the journal table and indexes');
  assert.equal(runMigrations(providerTrashV21Upgrade).version, migrations.at(-1).version,
    'the provider-Trash journal migration safely retries');
  assert.deepEqual(providerTrashV21Upgrade.pragma('foreign_key_check'), []);
  providerTrashV21Upgrade.close();

  const providerQuotaV22Upgrade = new Database(':memory:');
  runMigrations(providerQuotaV22Upgrade, migrations.slice(0, 21));
  const providerQuotaMigration = migrations.find(migration => migration.version === 22);
  const interruptedProviderQuota = migrations.map(migration => migration.version === 22
    ? { ...migration, sql: undefined, up(database) { database.exec(providerQuotaMigration.sql); throw new Error('simulated provider quota migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(providerQuotaV22Upgrade, interruptedProviderQuota), /simulated provider quota migration interruption/);
  assert.equal(providerQuotaV22Upgrade.pragma('user_version', { simple: true }), 21,
    'an interrupted provider quota migration preserves the previous schema version');
  assert.equal(providerQuotaV22Upgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_provider_usage'").get(), undefined,
    'an interrupted provider quota migration rolls back its table and index');
  assert.equal(runMigrations(providerQuotaV22Upgrade, migrations.slice(0, 22)).version, 22, 'provider quota usage migration safely retries');
  assert.deepEqual(providerQuotaV22Upgrade.pragma('foreign_key_check'), []);
  providerQuotaV22Upgrade.close();

  const providerTrashOwnerV23Upgrade = new Database(':memory:');
  runMigrations(providerTrashOwnerV23Upgrade, migrations.slice(0, 22));
  const providerTrashOwnerMigration = migrations.find(migration => migration.version === 23);
  const interruptedProviderTrashOwner = migrations.map(migration => migration.version === 23
    ? { ...migration, sql: undefined, up(database) { database.exec(providerTrashOwnerMigration.sql); throw new Error('simulated provider-Trash owner migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(providerTrashOwnerV23Upgrade, interruptedProviderTrashOwner), /simulated provider-Trash owner migration interruption/);
  assert.equal(providerTrashOwnerV23Upgrade.pragma('user_version', { simple: true }), 22,
    'an interrupted provider-Trash owner migration preserves the previous schema version');
  assert.equal(providerTrashOwnerV23Upgrade.prepare("SELECT 1 FROM pragma_table_info('storage_provider_trash') WHERE name='quota_owner_id'").get(), undefined,
    'an interrupted provider-Trash owner migration rolls back its column');
  assert.equal(runMigrations(providerTrashOwnerV23Upgrade, migrations.slice(0, 23)).version, 23, 'provider-Trash owner migration safely retries');
  assert.ok(providerTrashOwnerV23Upgrade.prepare("SELECT 1 FROM pragma_table_info('storage_provider_trash') WHERE name='quota_owner_id'").get());
  assert.deepEqual(providerTrashOwnerV23Upgrade.pragma('foreign_key_check'), []);
  providerTrashOwnerV23Upgrade.close();

  const folderTrashV24Upgrade = new Database(':memory:');
  runMigrations(folderTrashV24Upgrade, migrations.slice(0, 23));
  const folderTrashMigration = migrations.find(migration => migration.version === 24);
  const interruptedFolderTrash = migrations.map(migration => migration.version === 24
    ? { ...migration, sql: undefined, up(database) { database.exec(folderTrashMigration.sql); throw new Error('simulated folder-Trash migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(folderTrashV24Upgrade, interruptedFolderTrash), /simulated folder-Trash migration interruption/);
  assert.equal(folderTrashV24Upgrade.pragma('user_version', { simple: true }), 23,
    'an interrupted folder-Trash migration preserves the previous schema version');
  assert.equal(folderTrashV24Upgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='folder_trash'").get(), undefined,
    'an interrupted folder-Trash migration rolls back its table and index');
  assert.equal(runMigrations(folderTrashV24Upgrade, migrations.slice(0, 24)).version, 24, 'folder-Trash migration safely retries');
  assert.deepEqual(folderTrashV24Upgrade.pragma('foreign_key_check'), []);
  folderTrashV24Upgrade.close();

  const localdropCursorV25Upgrade = new Database(':memory:');
  runMigrations(localdropCursorV25Upgrade, migrations.slice(0, 24));
  localdropCursorV25Upgrade.prepare(`INSERT INTO localdrop_rooms
    (code,host_peer_id,host_token_hash,created_at,last_activity,expires_at,audit_ref)
    VALUES('CURSOR1','host','hash',1,1,9999999999999,'cursor-test-room')`).run();
  const oldMessageId = Number(localdropCursorV25Upgrade.prepare(`INSERT INTO localdrop_messages
    (room_code,recipient_peer_id,sender_peer_id,message_type,created_at)
    VALUES('CURSOR1','host','guest','offer',1)`).run().lastInsertRowid);
  const localdropCursorMigration = migrations.find(migration => migration.version === 25);
  const interruptedLocaldropCursor = migrations.map(migration => migration.version === 25
    ? { ...migration, sql: undefined, up(database) { database.exec(localdropCursorMigration.sql); throw new Error('simulated LocalDrop cursor migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(localdropCursorV25Upgrade, interruptedLocaldropCursor), /simulated LocalDrop cursor migration interruption/);
  assert.equal(localdropCursorV25Upgrade.pragma('user_version', { simple: true }), 24,
    'an interrupted LocalDrop cursor migration preserves the prior version');
  assert.equal(localdropCursorV25Upgrade.prepare('SELECT COUNT(*) AS n FROM localdrop_messages').get().n, 1,
    'an interrupted LocalDrop cursor migration preserves queued messages');
  assert.equal(runMigrations(localdropCursorV25Upgrade).version, migrations.at(-1).version,
    'the LocalDrop cursor migration can safely retry');
  localdropCursorV25Upgrade.prepare('DELETE FROM localdrop_messages WHERE room_code=?').run('CURSOR1');
  const nextMessageId = Number(localdropCursorV25Upgrade.prepare(`INSERT INTO localdrop_messages
    (room_code,recipient_peer_id,sender_peer_id,message_type,created_at)
    VALUES('CURSOR1','host','guest','peer-left',2)`).run().lastInsertRowid);
  assert.ok(nextMessageId > oldMessageId,
    'a deleted queue keeps monotonically increasing message cursors so peers do not skip rejoined/left messages');
  assert.deepEqual(localdropCursorV25Upgrade.pragma('foreign_key_check'), []);
  localdropCursorV25Upgrade.close();

  const phase2IdentityV27Upgrade = new Database(':memory:');
  runMigrations(phase2IdentityV27Upgrade, migrations.slice(0, 26));
  const phase2IdentityMigration = migrations.find(migration => migration.version === 27);
  const interruptedPhase2Identity = migrations.map(migration => migration.version === 27
    ? { ...migration, sql: undefined, up(database) { database.exec(phase2IdentityMigration.sql); throw new Error('simulated Phase 2 identity migration interruption'); } }
    : migration);
  assert.throws(() => runMigrations(phase2IdentityV27Upgrade, interruptedPhase2Identity), /simulated Phase 2 identity migration interruption/);
  assert.equal(phase2IdentityV27Upgrade.pragma('user_version', { simple: true }), 26,
    'an interrupted Phase 2 identity migration preserves the previous schema version');
  assert.equal(phase2IdentityV27Upgrade.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fs_inodes'").get(), undefined,
    'an interrupted Phase 2 identity migration rolls back its tables');
  assert.equal(runMigrations(phase2IdentityV27Upgrade).version, migrations.at(-1).version, 'Phase 2 identity migration safely retries');
  assert.ok(phase2IdentityV27Upgrade.prepare("SELECT 1 FROM pragma_table_info('files') WHERE name='storage_root'").get(),
    'Phase 2 migration adds storage_root to files');
  assert.ok(phase2IdentityV27Upgrade.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name='project_id'").get(),
    'Phase 2 migration adds project_id to users');
  assert.ok(phase2IdentityV27Upgrade.prepare("SELECT 1 FROM pragma_table_info('audit_events') WHERE name='actor_label'").get(),
    'Phase 2 migration adds actor_label to audit_events');
  assert.deepEqual(phase2IdentityV27Upgrade.pragma('foreign_key_check'), []);
  phase2IdentityV27Upgrade.close();

  const modified = migrations.map(migration => migration.version === 1
    ? { ...migration, sql: 'SELECT 1;' }
    : migration);
  assert.throws(() => runMigrations(db, modified), /integrity failure/);
  assert.throws(() => validateMigrationList([migrations[1], migrations[0]]), /ordered and contiguous/,
    'migration ordering is validated before execution');
  assert.throws(() => validateMigrationList([{ version: 1, name: 'duplicate', sql: 'SELECT 1;' },
    { version: 2, name: 'duplicate', sql: 'SELECT 2;' }]), /unique non-empty name/,
  'migration names cannot collide');
  assert.throws(() => validateMigrationList([{ version: 1, name: 'ambiguous', sql: 'SELECT 1;', up() {} }]), /exactly one/,
    'migration implementation source must be unambiguous');

  db.prepare('UPDATE users SET quota_bytes=100 WHERE id=1').run();
  const reservation = reserveUserQuota(db, 1, 60, { operation: 'test-copy' });
  assert.equal(assertUserQuota(db, 1, 40).reservedBytes, 60, 'active reservations count against quota');
  assert.throws(() => reserveUserQuota(db, 1, 41), error => error.status === 413,
    'a second operation cannot claim bytes already reserved');
  assert.throws(() => db.transaction(() => consumeQuotaReservation(db, reservation.id, 1, () => { throw new Error('simulated failure'); })).immediate(), /simulated failure/);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM quota_reservations WHERE id=?').get(reservation.id).count, 1,
    'failed operation rolls reservation consumption back');
  db.transaction(() => consumeQuotaReservation(db, reservation.id, 1, () => 'committed')).immediate();
  assert.equal(db.prepare('SELECT COUNT(*) count FROM quota_reservations WHERE id=?').get(reservation.id).count, 0,
    'successful operation consumes its reservation exactly once');
  assert.equal(releaseQuotaReservation(db, reservation.id, 1), false, 'releasing an already-consumed reservation is safe');
  reserveUserQuota(db, 1, 70, { now: Date.now() - 5000, ttlMs: 1000, id: 'expired-test-reservation' });
  assert.equal(assertUserQuota(db, 1, 100).reservedBytes, 0, 'expired reservations stop counting against quota');

  const queue = createJobQueue(db, { leaseMs: 1000 });
  const jobId = queue.enqueue('test.recover', { value: 7 }, { maxAttempts: 2, availableAt: 100 });
  const claimed = queue.claim({ at: 100, owner: 'worker-one' });
  assert.equal(claimed.id, jobId);
  assert.equal(queue.claim({ at: 101, owner: 'worker-two' }), null, 'a valid lease prevents duplicate concurrent claims');
  const recovered = queue.claim({ at: 1101, owner: 'worker-two' });
  assert.equal(recovered.lease_owner, 'worker-two', 'an expired lease is recoverable after restart');
  assert.equal(queue.succeed(recovered, { at: 1102 }), true);
  const retryId = queue.enqueue('test.retry', { value: 8 }, { maxAttempts: 2, availableAt: 100 });
  const retry = queue.claim({ at: 100, owner: 'retry-worker' });
  assert.equal(retry.id, retryId);
  assert.equal(queue.fail(retry, new Error('transient failure'), { at: 100 }), true);
  assert.equal(queue.get(retryId).status, 'pending', 'a retryable failure returns to pending');
  const finalTry = queue.claim({ at: 1100, owner: 'retry-worker-2' });
  assert.equal(queue.fail(finalTry, new Error('terminal failure'), { at: 1100 }), true);
  assert.equal(queue.get(retryId).status, 'failed', 'retry limit records terminal failure');
  const renewId = queue.enqueue('test.renew', {}, { availableAt: 2000 });
  const renewable = queue.claim({ at: 2000, owner: 'long-worker' });
  assert.equal(renewable.id, renewId);
  assert.equal(queue.renew(renewable, { at: 2500 }), true, 'active worker can extend a live lease');
  assert.equal(queue.claim({ at: 3000, owner: 'duplicate-worker' }), null, 'renewed lease prevents duplicate execution');
  assert.equal(queue.succeed(renewable, { at: 3100 }), true);
  const exhaustedId = queue.enqueue('test.crashed-final', {}, { maxAttempts: 1, availableAt: 4000 });
  assert.equal(queue.claim({ at: 4000, owner: 'crashed-worker' }).id, exhaustedId);
  assert.equal(queue.claim({ at: 5000, owner: 'recovery-worker' }), null);
  assert.equal(queue.get(exhaustedId).status, 'failed', 'a crash on the final attempt is terminally recorded after lease expiry');
  const firstRecurring = ensureMaintenanceJobs(queue, { now: 20_000, intervalMs: 5000 });
  const duplicateRecurring = ensureMaintenanceJobs(queue, { now: 21_000, intervalMs: 5000 });
  assert.deepEqual(duplicateRecurring, firstRecurring, 'recurring scheduling cannot create duplicate active jobs');
  const jobNow = Date.now();
  db.prepare(`INSERT INTO localdrop_rooms(code,host_peer_id,host_token_hash,created_at,last_activity,expires_at)
    VALUES('EXPIRE1','host','hash',?,?,?)`).run(jobNow - 1000, jobNow - 1000, jobNow - 1);
  const handlers = createMaintenanceHandlers({ db });
  const localdropHandler = handlers.get('maintenance.expire-localdrop');
  assert.equal(localdropHandler({}, { id: firstRecurring[1], attempt: 1 }), 1);
  assert.equal(db.prepare("SELECT COUNT(*) count FROM localdrop_rooms WHERE code='EXPIRE1'").get().count, 0,
    'registered maintenance handler removes expired LocalDrop rows and cascades messages');
  assert.equal(queue.get(firstRecurring[0]).status, 'pending');

  const brokenDb = new Database(':memory:');
  brokenDb.exec('CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, password TEXT NOT NULL);');
  const broken = [{ version: 1, name: 'broken', sql: 'CREATE TABLE partial(id); CREATE TABLE partial(id);' }];
  assert.throws(() => runMigrations(brokenDb, broken));
  assert.equal(brokenDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='partial'").get(), undefined,
    'failed migration rolls back all schema changes');
  assert.equal(brokenDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get(), undefined,
    'failed first migration rolls back creation of the migration ledger');
  brokenDb.close();

  const retryDb = new Database(':memory:');
  retryDb.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, password TEXT NOT NULL);
    INSERT INTO users VALUES(1,'retry-user','hash');
    CREATE TABLE folders(id INTEGER PRIMARY KEY,name TEXT NOT NULL,path TEXT NOT NULL,created_at TEXT NOT NULL,user_id INTEGER);
    INSERT INTO folders VALUES(1,'Same','Same','2026-01-01',1),(2,'Same','Same','2026-01-02',1);
  `);
  assert.throws(() => runMigrations(retryDb), /duplicate path/);
  assert.equal(retryDb.pragma('user_version', { simple: true }), 0);
  assert.equal(retryDb.pragma('foreign_keys', { simple: true }), 1,
    'foreign-key enforcement is restored after a failed baseline attempt');
  assert.equal(retryDb.prepare('SELECT COUNT(*) count FROM folders').get().count, 2,
    'failed baseline migration preserves every existing folder row');
  assert.equal(retryDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shares'").get(), undefined,
    'baseline DDL rolls back as one transaction');
  assert.equal(retryDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get(), undefined,
    'failed baseline rolls back creation of the migration ledger as well as its entries');
  retryDb.prepare('UPDATE folders SET path=? WHERE id=2').run('Same (2)');
  assert.equal(runMigrations(retryDb).version, migrations.at(-1).version, 'corrected input can retry without resetting the database');
  assert.deepEqual(retryDb.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
  assert.equal(retryDb.prepare('SELECT COUNT(*) count FROM folders').get().count, 2);
  retryDb.close();

  const backupFailureDb = new Database(':memory:');
  const blockedBackupPath = path.join(root, 'backup-path-is-a-file');
  fs.writeFileSync(blockedBackupPath, 'preserve this unrelated sentinel');
  assert.throws(() => runMigrations(backupFailureDb, undefined, { backupDir: blockedBackupPath }), /pre-migration backup failed/,
    'migration stops when it cannot create a verified pre-migration backup');
  assert.equal(backupFailureDb.pragma('user_version', { simple: true }), 0);
  assert.equal(backupFailureDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get(), undefined,
    'backup failure occurs before migration ledger or schema changes');
  assert.equal(fs.readFileSync(blockedBackupPath, 'utf8'), 'preserve this unrelated sentinel',
    'backup failure handling preserves an existing non-directory path');
  backupFailureDb.close();

  const integrityDb = new Database(':memory:');
  const integrityProxy = new Proxy(integrityDb, {
    get(target, property) {
      if (property === 'pragma') return (statement, options) => {
        if (String(statement).toLowerCase().startsWith('integrity_check')) {
          return [{ integrity_check: 'injected integrity failure' }];
        }
        return target.pragma(statement, options);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  assert.throws(() => runMigrations(integrityProxy), /Migration integrity check failed: injected integrity failure/,
    'a failed post-migration integrity check aborts the migration transaction');
  assert.equal(integrityDb.pragma('user_version', { simple: true }), 0);
  assert.equal(integrityDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get(), undefined,
    'integrity failure rolls baseline schema changes back');
  assert.equal(integrityDb.pragma('foreign_keys', { simple: true }), 1);
  integrityDb.close();

  const futureDb = new Database(':memory:');
  futureDb.pragma('user_version = 99');
  assert.throws(() => runMigrations(futureDb), /newer than supported/);
  futureDb.close();

  const fkDb = new Database(':memory:');
  runMigrations(fkDb);
  assert.equal(fkDb.pragma('foreign_keys', { simple: true }), 1);
  assert.ok(fkDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='files'").get(),
    'fresh database creates the baseline schema');
  fkDb.close();
  console.log('Migration tests passed: fresh install, v0 preservation, verified backup, repeat, checksums/order, rollback/retry, future version, concurrency, WAL, busy timeout, FULL sync, foreign keys, legacy device-scope narrowing, lock-null, shared-lock scope and storage-grant migration rollback/retry, provider quota and Trash quota-owner migration rollback/retry, quota reservation lifecycle, and durable job lease/retry recovery.');
} finally {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}
