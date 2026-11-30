'use strict';

const crypto = require('crypto');
const fs = require('node:fs');
const { migrateLegacyV0 } = require('./legacy-v0');
const { createMigrationBackup } = require('./migration-backup');

const legacyBaseline = {
  version: 0,
  name: 'legacy_v0_baseline',
  up: migrateLegacyV0,
  sourceFile: require.resolve('./legacy-v0'),
  foreignKeysDisabled: true
};

// These are checksums emitted by the previously integrated migration lineage.
// Keep this allowlist exact: it permits known historical schemas to reach the
// v6 compatibility migration, without accepting edited or unknown history.
const historicalMigrationChecksums = new Map([
  [3, { name: 'atomic_quota_reservations', checksum: '8543dc51f2820e9a1ec0d0ee84b95225070741be3cf10f1ef1f339897fe4b7ba' }],
  [4, { name: 'durable_background_jobs', checksum: 'de856241d2a06cc2f811be7a93a00d2431d747491211803f55869d063eb47477' }],
  [5, { name: 'durable_localdrop_and_request_budgets', checksum: 'bb805a0ffde09c42f2dca05b398583507fe29ad7d6be84ca94619919eab2230a' }],
  [6, { name: 'job_deduplication_keys', checksum: 'cddcb08f55715ba0dae519ca1fc8481dc07b6fc00de507a9faf05e5bca140ac2' }]
]);

function matchesKnownMigration(row, migration) {
  if (row.name === migration.name && row.checksum === checksum(migration)) return true;
  const historical = historicalMigrationChecksums.get(row.version);
  return !!historical && row.name === historical.name && row.checksum === historical.checksum;
}

function normalizeHistoricalV3ToV5(db) {
  const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quota_reservations'").get()
      && columns('quota_reservations').has('reserved_bytes')) {
    db.exec(`ALTER TABLE quota_reservations RENAME TO quota_reservations_v5;
      CREATE TABLE quota_reservations (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        operation TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes >= 0),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL CHECK(expires_at > created_at)
      );
      INSERT INTO quota_reservations(id,user_id,operation,bytes,created_at,expires_at)
        SELECT reservation_id,user_id,operation,reserved_bytes,created_at,expires_at FROM quota_reservations_v5;
      DROP TABLE quota_reservations_v5;
      CREATE INDEX idx_quota_reservations_user_expiry ON quota_reservations(user_id,expires_at);`);
  }

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='background_jobs'").get()
      && columns('background_jobs').has('job_id')) {
    db.exec(`ALTER TABLE background_jobs RENAME TO background_jobs_v5;
      CREATE TABLE background_jobs (
        id INTEGER PRIMARY KEY,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 20),
        available_at INTEGER NOT NULL,
        lease_owner TEXT,
        lease_until INTEGER,
        last_error TEXT,
        dedupe_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK((status='running' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL) OR status!='running')
      );
      INSERT INTO background_jobs
        (id,type,payload_json,status,attempts,max_attempts,available_at,lease_owner,lease_until,last_error,dedupe_key,created_at,updated_at)
      SELECT row_number() OVER (ORDER BY created_at,job_id), kind, COALESCE(payload_json,'{}'),
        CASE WHEN state='queued' THEN 'pending'
             WHEN state='processing' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL THEN 'running'
             WHEN state='processing' THEN 'pending'
             ELSE state END,
        attempts, MIN(MAX(max_attempts,1),20), run_at,
        CASE WHEN state='processing' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL THEN lease_owner END,
        CASE WHEN state='processing' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL THEN lease_until END,
        last_error_code, unique_key, created_at, updated_at
      FROM background_jobs_v5 ORDER BY created_at,job_id;
      DROP TABLE background_jobs_v5;
      CREATE INDEX idx_background_jobs_claim ON background_jobs(status,available_at,lease_until,id);
      CREATE UNIQUE INDEX uq_background_active_dedupe ON background_jobs(dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('pending','running');`);
  }

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='localdrop_sessions'").get()) {
    const roomColumns = columns('localdrop_rooms');
    if (!roomColumns.size) {
      db.exec(`CREATE TABLE localdrop_rooms (
        code TEXT PRIMARY KEY, host_peer_id TEXT NOT NULL, host_token_hash TEXT NOT NULL,
        guest_peer_id TEXT, guest_token_hash TEXT, created_at INTEGER NOT NULL,
        last_activity INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        CHECK((guest_peer_id IS NULL AND guest_token_hash IS NULL) OR
              (guest_peer_id IS NOT NULL AND guest_token_hash IS NOT NULL))
      );
      INSERT INTO localdrop_rooms(code,host_peer_id,host_token_hash,guest_peer_id,guest_token_hash,created_at,last_activity,expires_at)
        SELECT code,host_peer_id,host_token_hash,guest_peer_id,guest_token_hash,created_at,last_activity,
          CASE WHEN closed_at IS NULL THEN expires_at ELSE MIN(expires_at,closed_at) END
        FROM localdrop_sessions;
      ALTER TABLE localdrop_messages RENAME TO localdrop_messages_v5;
      CREATE TABLE localdrop_messages (
        id INTEGER PRIMARY KEY, room_code TEXT NOT NULL REFERENCES localdrop_rooms(code) ON DELETE CASCADE,
        recipient_peer_id TEXT NOT NULL, sender_peer_id TEXT NOT NULL, message_type TEXT NOT NULL,
        data_json TEXT, created_at INTEGER NOT NULL
      );
      INSERT INTO localdrop_messages(id,room_code,recipient_peer_id,sender_peer_id,message_type,data_json,created_at)
        SELECT m.id,s.code,m.recipient_peer_id,m.sender_peer_id,m.type,m.data_json,m.created_at
        FROM localdrop_messages_v5 m JOIN localdrop_sessions s ON s.id=m.session_id;
      DROP TABLE localdrop_messages_v5;
      DROP TABLE localdrop_sessions;
      CREATE INDEX idx_localdrop_rooms_expiry ON localdrop_rooms(expires_at);
      CREATE INDEX idx_localdrop_messages_poll ON localdrop_messages(room_code,id,recipient_peer_id);`);
    }
  }
}

const migrations = [
  {
    version: 1,
    name: 'core_security_foundation',
    sql: `
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        result TEXT NOT NULL CHECK (result IN ('success','failure')),
        request_ip TEXT,
        request_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_audit_events_created ON audit_events(created_at);
      CREATE INDEX idx_audit_events_actor ON audit_events(actor_user_id, created_at);

      CREATE TABLE auth_attempts (
        bucket TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
        window_started_at INTEGER NOT NULL,
        blocked_until INTEGER
      );

      CREATE TABLE device_credentials (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX idx_device_credentials_user ON device_credentials(user_id, revoked_at);
    `
  },
  {
    version: 2,
    name: 'notes_webdav_upload_schema',
    up(db) {
      const addColumn = (table, name, declaration) => {
        const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
        if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
      };
      db.exec(`
        CREATE TABLE IF NOT EXISTS notes(
          id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,title TEXT NOT NULL DEFAULT '',body TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS note_shares(
          token TEXT PRIMARY KEY,note_id INTEGER NOT NULL,created_at TEXT NOT NULL,expires_at TEXT,password_hash TEXT,max_views INTEGER,view_count INTEGER NOT NULL DEFAULT 0,revoked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS notebooks(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,name TEXT NOT NULL,created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS note_tags_def(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,name TEXT NOT NULL,created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS note_tag_map(note_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,PRIMARY KEY(note_id,tag_id));
        CREATE TABLE IF NOT EXISTS note_versions(id INTEGER PRIMARY KEY,note_id INTEGER NOT NULL,revision INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,word_count INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL,created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS note_attachments(id INTEGER PRIMARY KEY,note_id INTEGER NOT NULL,file_id INTEGER NOT NULL,source TEXT NOT NULL DEFAULT 'manual',created_at TEXT NOT NULL,UNIQUE(note_id,file_id));
        CREATE TABLE IF NOT EXISTS note_links(note_id INTEGER NOT NULL,target TEXT NOT NULL,PRIMARY KEY(note_id,target));
        CREATE TABLE IF NOT EXISTS note_templates(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,name TEXT NOT NULL,title TEXT NOT NULL DEFAULT '',body TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS note_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS webdav_credentials(
          id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,label TEXT NOT NULL DEFAULT 'WebDAV device',token_hash TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,revoked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS upload_requests(
          id INTEGER PRIMARY KEY,token TEXT NOT NULL UNIQUE,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,password_hash TEXT,revoked_at TEXT
        );
      `);
      for (const [table, columns] of Object.entries({
        notes: [
          ['notebook_id', 'INTEGER'], ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
          ['favorite', 'INTEGER NOT NULL DEFAULT 0'], ['archived', 'INTEGER NOT NULL DEFAULT 0'],
          ['trashed_at', 'TEXT'], ['revision', 'INTEGER NOT NULL DEFAULT 1'],
          ['body_text', "TEXT NOT NULL DEFAULT ''"], ['word_count', 'INTEGER NOT NULL DEFAULT 0'],
          ['daily_date', 'TEXT'], ['activity_at', 'TEXT'], ['last_version_at', 'TEXT']
        ],
        note_shares: [['allow_download', 'INTEGER NOT NULL DEFAULT 1']]
      })) for (const [name, declaration] of columns) addColumn(table, name, declaration);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS ux_notebooks_user_name ON notebooks(user_id,name COLLATE NOCASE);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_tags_user_name ON note_tags_def(user_id,name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_note_tag_map_tag ON note_tag_map(tag_id);
        CREATE INDEX IF NOT EXISTS idx_note_versions_note ON note_versions(note_id,id);
        CREATE INDEX IF NOT EXISTS idx_note_attachments_file ON note_attachments(file_id);
        CREATE INDEX IF NOT EXISTS idx_note_links_target ON note_links(target);
        CREATE INDEX IF NOT EXISTS idx_note_templates_user ON note_templates(user_id);
        CREATE INDEX IF NOT EXISTS idx_notes_user_state ON notes(user_id,trashed_at,archived,updated_at);
        CREATE INDEX IF NOT EXISTS idx_notes_user_activity ON notes(user_id,activity_at);
        CREATE INDEX IF NOT EXISTS idx_notes_user_notebook ON notes(user_id,notebook_id);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_notes_daily ON notes(user_id,daily_date) WHERE daily_date IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_webdav_credentials_user ON webdav_credentials(user_id);
        CREATE INDEX IF NOT EXISTS idx_upload_requests_user ON upload_requests(user_id,created_at);
      `);
    }
  },
  {
    version: 3,
    name: 'quota_reservations',
    sql: `
      CREATE TABLE quota_reservations (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        operation TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK (bytes > 0),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
      );
      CREATE INDEX idx_quota_reservations_user_expiry ON quota_reservations(user_id, expires_at);
    `
  },
  {
    version: 4,
    name: 'durable_job_queue',
    sql: `
      CREATE TABLE background_jobs (
        id INTEGER PRIMARY KEY,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
        available_at INTEGER NOT NULL,
        lease_owner TEXT,
        lease_until INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((status = 'running' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL) OR status != 'running')
      );
      CREATE INDEX idx_background_jobs_claim ON background_jobs(status, available_at, lease_until, id);
    `
  },
  {
    version: 5,
    name: 'persistent_localdrop_signalling',
    sql: `
      CREATE TABLE localdrop_rooms (
        code TEXT PRIMARY KEY,
        host_peer_id TEXT NOT NULL,
        host_token_hash TEXT NOT NULL,
        guest_peer_id TEXT,
        guest_token_hash TEXT,
        created_at INTEGER NOT NULL,
        last_activity INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        CHECK ((guest_peer_id IS NULL AND guest_token_hash IS NULL) OR
               (guest_peer_id IS NOT NULL AND guest_token_hash IS NOT NULL))
      );
      CREATE INDEX idx_localdrop_rooms_expiry ON localdrop_rooms(expires_at);
      CREATE TABLE localdrop_messages (
        id INTEGER PRIMARY KEY,
        room_code TEXT NOT NULL REFERENCES localdrop_rooms(code) ON DELETE CASCADE,
        recipient_peer_id TEXT NOT NULL,
        sender_peer_id TEXT NOT NULL,
        message_type TEXT NOT NULL,
        data_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_localdrop_messages_poll ON localdrop_messages(room_code,id,recipient_peer_id);
    `
  },
  {
    version: 6,
    name: 'job_deduplication_keys',
    up(db) {
      normalizeHistoricalV3ToV5(db);
      const columns = new Set(db.prepare('PRAGMA table_info(background_jobs)').all().map(column => column.name));
      if (!columns.has('dedupe_key')) db.exec('ALTER TABLE background_jobs ADD COLUMN dedupe_key TEXT');
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_background_active_dedupe ON background_jobs(dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN ('pending','running')`);
    }
  },
  {
    version: 7,
    name: 'drop_room_upload_reservations',
    sql: `
      CREATE TABLE drop_room_reservations (
        id TEXT PRIMARY KEY,
        room_id INTEGER NOT NULL REFERENCES drop_rooms(id) ON DELETE CASCADE,
        bytes INTEGER NOT NULL CHECK(bytes > 0),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX idx_drop_room_reservations_expiry ON drop_room_reservations(expires_at);
      CREATE INDEX idx_drop_room_reservations_room ON drop_room_reservations(room_id,expires_at);
    `
  },
  {
    version: 8,
    name: 'persistent_webdav_locks',
    sql: `
      CREATE TABLE webdav_locks (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        root_path TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL CHECK(scope = 'exclusive'),
        depth TEXT NOT NULL CHECK(depth IN ('0','infinity')),
        owner TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL CHECK(expires_at > created_at)
      );
      CREATE INDEX idx_webdav_locks_user_expiry ON webdav_locks(user_id,expires_at);
      CREATE INDEX idx_webdav_locks_user_path ON webdav_locks(user_id,root_path);
    `
  },
  {
    version: 9,
    name: 'localdrop_audit_references',
    up(db) {
      db.exec('ALTER TABLE localdrop_rooms ADD COLUMN audit_ref TEXT');
      const update = db.prepare('UPDATE localdrop_rooms SET audit_ref=? WHERE code=?');
      for (const row of db.prepare('SELECT code FROM localdrop_rooms').all()) {
        update.run(crypto.randomUUID(), row.code);
      }
      db.exec('CREATE UNIQUE INDEX uq_localdrop_audit_ref ON localdrop_rooms(audit_ref)');
    }
  },
  {
    version: 10,
    name: 'least_privilege_device_scopes',
    up(db) {
      const replacement = JSON.stringify(['files:read', 'files:write', 'profile:read']);
      const update = db.prepare('UPDATE device_credentials SET scopes=? WHERE id=?');
      for (const row of db.prepare('SELECT id,scopes FROM device_credentials').all()) {
        let scopes;
        try { scopes = JSON.parse(row.scopes); } catch { continue; }
        if (Array.isArray(scopes) && scopes.includes('user')) update.run(replacement, row.id);
      }
    }
  },
  {
    version: 11,
    name: 'webdav_lock_null_resources',
    sql: `
      ALTER TABLE webdav_locks
        ADD COLUMN lock_null INTEGER NOT NULL DEFAULT 0 CHECK(lock_null IN (0,1));
    `
  },
  {
    version: 12,
    name: 'read_only_storage_provider_grants',
    sql: `
      CREATE TABLE storage_provider_grants (
        id INTEGER PRIMARY KEY,
        provider_id TEXT NOT NULL CHECK(length(provider_id) BETWEEN 1 AND 80),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        permission TEXT NOT NULL DEFAULT 'read' CHECK(permission = 'read'),
        path_prefix TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE(provider_id,user_id,path_prefix)
      );
      CREATE INDEX idx_storage_provider_grants_user ON storage_provider_grants(user_id,provider_id);
      CREATE INDEX idx_storage_provider_grants_provider ON storage_provider_grants(provider_id,user_id);
    `
  },
  {
    version: 13,
    name: 'per_user_change_event_journal',
    sql: `
      CREATE TABLE change_events (
        id INTEGER PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL CHECK(length(event_type) BETWEEN 1 AND 40),
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_change_events_user_id ON change_events(user_id,id);
      CREATE INDEX idx_change_events_created ON change_events(created_at,id);
    `
  },
  {
    version: 14,
    name: 'resumable_upload_sessions',
    sql: `
      CREATE TABLE upload_sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        folder TEXT NOT NULL DEFAULT '',
        size INTEGER NOT NULL CHECK(size >= 0),
        mime TEXT,
        received_bytes INTEGER NOT NULL DEFAULT 0 CHECK(received_bytes >= 0 AND received_bytes <= size),
        reservation_id TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','completed')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        completed_at INTEGER,
        completed_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
        CHECK(status='open' OR reservation_id IS NULL)
      );
      CREATE INDEX idx_upload_sessions_user_state ON upload_sessions(user_id,status,expires_at);
      CREATE INDEX idx_upload_sessions_expiry ON upload_sessions(expires_at,status);

      CREATE TABLE upload_parts (
        upload_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
        part_number INTEGER NOT NULL CHECK(part_number >= 0),
        stored_name TEXT NOT NULL UNIQUE,
        size INTEGER NOT NULL CHECK(size > 0),
        sha256 TEXT NOT NULL CHECK(length(sha256)=64),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(upload_id,part_number)
      );
      CREATE INDEX idx_upload_parts_stored_name ON upload_parts(stored_name);
    `
  },
  {
    version: 15,
    name: 'localdrop_session_request_budgets',
    sql: `
      CREATE TABLE localdrop_rate_limits (
        token_hash TEXT NOT NULL CHECK(length(token_hash)=64),
        endpoint TEXT NOT NULL CHECK(endpoint IN ('poll','signal')),
        window_started_at INTEGER NOT NULL,
        request_count INTEGER NOT NULL CHECK(request_count BETWEEN 1 AND 1000000),
        PRIMARY KEY(token_hash,endpoint)
      );
      CREATE INDEX idx_localdrop_rate_window ON localdrop_rate_limits(window_started_at);
    `
  },
  {
    version: 16,
    name: 'webdav_shared_lock_scopes',
    up(db) {
      db.exec(`CREATE TABLE webdav_locks_v16 (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        root_path TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL CHECK(scope IN ('exclusive','shared')),
        depth TEXT NOT NULL CHECK(depth IN ('0','infinity')),
        owner TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
        lock_null INTEGER NOT NULL DEFAULT 0 CHECK(lock_null IN (0,1))
      )`);
      db.exec(`INSERT INTO webdav_locks_v16
        (id,user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null)
        SELECT id,user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null
        FROM webdav_locks`);
      db.exec('DROP TABLE webdav_locks');
      db.exec('ALTER TABLE webdav_locks_v16 RENAME TO webdav_locks');
      db.exec(`CREATE INDEX idx_webdav_locks_user_expiry ON webdav_locks(user_id,expires_at);
        CREATE INDEX idx_webdav_locks_user_path ON webdav_locks(user_id,root_path)`);
    }
  },
  {
    version: 17,
    name: 'webdav_encrypted_lock_tokens',
    sql: 'ALTER TABLE webdav_locks ADD COLUMN token_ciphertext TEXT'
  },
  {
    version: 18,
    name: 'background_job_results',
    sql: 'ALTER TABLE background_jobs ADD COLUMN result_json TEXT'
  },
  {
    version: 19,
    name: 'background_job_cancellation',
    sql: 'ALTER TABLE background_jobs ADD COLUMN cancel_requested_at INTEGER'
  },
  {
    version: 20,
    name: 'storage_provider_write_grants',
    sql: `
      CREATE TABLE storage_provider_grants_v20 (
        id INTEGER PRIMARY KEY,
        provider_id TEXT NOT NULL CHECK(length(provider_id) BETWEEN 1 AND 80),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        permission TEXT NOT NULL DEFAULT 'read' CHECK(permission IN ('read','write')),
        path_prefix TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE(provider_id,user_id,path_prefix)
      );
      INSERT INTO storage_provider_grants_v20
        (id,provider_id,user_id,permission,path_prefix,created_by,created_at)
      SELECT id,provider_id,user_id,permission,path_prefix,created_by,created_at
        FROM storage_provider_grants;
      DROP TABLE storage_provider_grants;
      ALTER TABLE storage_provider_grants_v20 RENAME TO storage_provider_grants;
      CREATE INDEX idx_storage_provider_grants_user ON storage_provider_grants(user_id,provider_id);
      CREATE INDEX idx_storage_provider_grants_provider ON storage_provider_grants(provider_id,user_id);
    `
  },
  {
    version: 21,
    name: 'storage_provider_trash_journal',
    sql: `
      CREATE TABLE storage_provider_trash (
        id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 16 AND 80),
        provider_id TEXT NOT NULL CHECK(length(provider_id) BETWEEN 1 AND 80),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        original_path TEXT NOT NULL,
        staged_path TEXT NOT NULL,
        item_type TEXT NOT NULL CHECK(item_type IN ('file','directory')),
        size INTEGER NOT NULL DEFAULT 0 CHECK(size >= 0),
        device TEXT NOT NULL,
        inode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','trashed','purging','recovery_required')),
        last_error TEXT,
        UNIQUE(provider_id,staged_path)
      );
      CREATE INDEX idx_storage_provider_trash_owner ON storage_provider_trash(user_id,provider_id,state,created_at DESC);
      CREATE INDEX idx_storage_provider_trash_recovery ON storage_provider_trash(state,created_at);
    `
  },
  {
    version: 22,
    name: 'storage_provider_active_quota_usage',
    sql: `
      CREATE TABLE storage_provider_usage (
        provider_id TEXT NOT NULL CHECK(length(provider_id) BETWEEN 1 AND 80),
        path TEXT NOT NULL CHECK(length(path) BETWEEN 1 AND 4096),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        size INTEGER NOT NULL CHECK(size >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(provider_id,path)
      );
      CREATE INDEX idx_storage_provider_usage_user ON storage_provider_usage(user_id,provider_id);
    `
  },
  {
    version: 23,
    name: 'provider_trash_quota_owner',
    sql: `
      ALTER TABLE storage_provider_trash
        ADD COLUMN quota_owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
    `
  },
  {
    version: 24,
    name: 'managed_folder_trash',
    sql: `
      CREATE TABLE folder_trash (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        original_path TEXT NOT NULL CHECK(length(original_path) BETWEEN 1 AND 4096),
        folder_snapshot_json TEXT NOT NULL,
        restore_file_ids_json TEXT NOT NULL,
        trashed_bytes INTEGER NOT NULL DEFAULT 0 CHECK(trashed_bytes >= 0),
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_folder_trash_owner_time ON folder_trash(user_id,created_at DESC,id DESC);
    `
  },
  {
    version: 25,
    name: 'monotonic_localdrop_message_cursors',
    sql: `
      CREATE TABLE localdrop_messages_v25 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_code TEXT NOT NULL REFERENCES localdrop_rooms(code) ON DELETE CASCADE,
        recipient_peer_id TEXT NOT NULL,
        sender_peer_id TEXT NOT NULL,
        message_type TEXT NOT NULL,
        data_json TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO localdrop_messages_v25
        (id,room_code,recipient_peer_id,sender_peer_id,message_type,data_json,created_at)
        SELECT id,room_code,recipient_peer_id,sender_peer_id,message_type,data_json,created_at
        FROM localdrop_messages ORDER BY id;
      DROP TABLE localdrop_messages;
      ALTER TABLE localdrop_messages_v25 RENAME TO localdrop_messages;
      CREATE INDEX idx_localdrop_messages_poll ON localdrop_messages(room_code,id,recipient_peer_id);
    `
  },
  {
    version: 26,
    name: 'native_device_sessions_and_rotating_refresh',
    sql: `
      CREATE TABLE native_sessions (
        id TEXT PRIMARY KEY CHECK(length(id)=36),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_name TEXT NOT NULL CHECK(length(device_name) BETWEEN 1 AND 80),
        access_token_hash TEXT NOT NULL UNIQUE,
        access_expires_at INTEGER NOT NULL,
        refresh_expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        revoked_at INTEGER,
        CHECK(access_expires_at <= refresh_expires_at)
      );
      CREATE INDEX idx_native_sessions_user ON native_sessions(user_id,revoked_at,created_at DESC);
      CREATE INDEX idx_native_sessions_access ON native_sessions(access_token_hash,access_expires_at,revoked_at);
      CREATE TABLE native_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER,
        replaced_by_hash TEXT REFERENCES native_refresh_tokens(token_hash),
        CHECK(replaced_by_hash IS NULL OR consumed_at IS NOT NULL)
      );
      CREATE INDEX idx_native_refresh_session ON native_refresh_tokens(session_id,created_at);
    `
  },
  {
    version: 27,
    name: 'phase2_identity_ownership_audit_actor',
    sql: `
      CREATE TABLE fs_inodes (
        dev INTEGER NOT NULL,
        ino INTEGER NOT NULL,
        file_id INTEGER NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY(dev, ino)
      );
      CREATE TABLE fs_dir_inodes (
        dev INTEGER NOT NULL,
        ino INTEGER NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        folder TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(dev, ino)
      );
      ALTER TABLE files ADD COLUMN storage_root TEXT NOT NULL DEFAULT 'legacy';
      CREATE INDEX idx_files_storage_root ON files(storage_root);
      ALTER TABLE users ADD COLUMN project_id INTEGER;
      ALTER TABLE audit_events ADD COLUMN actor_label TEXT;
    `
  },
  {
    version: 28,
    name: 'data_migration_jobs',
    sql: `
      CREATE TABLE migration_jobs (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN (
          'inventory','copying','verifying','cutover_ready','cutover','done','rolled_back','failed'
        )),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        manifest TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX idx_migration_jobs_created ON migration_jobs(created_at);
    `
  },
  {
    version: 29,
    name: 'migration_jobs_guardrails',
    sql: `
      -- Rebuild migration_jobs: drop the hard state CHECK (the engine now
      -- manages a wider, code-enforced state set including 'low_space') and
      -- add per-job lock columns (TTL-expiring, crash-safe worker lock).
      CREATE TABLE migration_jobs_v29 (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        manifest TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        lock_owner TEXT,
        lock_taken_at INTEGER
      );
      INSERT INTO migration_jobs_v29 (id, state, created_at, updated_at, manifest, progress, total, error)
        SELECT id, state, created_at, updated_at, manifest, progress, total, error FROM migration_jobs;
      DROP TABLE migration_jobs;
      ALTER TABLE migration_jobs_v29 RENAME TO migration_jobs;
      CREATE INDEX idx_migration_jobs_created ON migration_jobs(created_at);
    `
  },
  {
    version: 30,
    name: 'admin_totp',
    sql: `
      CREATE TABLE admin_totp (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        secret_enc TEXT NOT NULL,
        secret_iv TEXT NOT NULL,
        secret_tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        enabled_at TEXT,
        last_used_step INTEGER
      );
      CREATE TABLE recovery_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        used_at TEXT,
        used_step INTEGER
      );
      CREATE INDEX idx_recovery_codes_user ON recovery_codes(user_id);
      CREATE TABLE two_factor_challenges (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_two_factor_challenges_hash ON two_factor_challenges(token_hash);
      ALTER TABLE users ADD COLUMN auth_epoch INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    version: 31,
    name: 'remove_two_factor_auth',
    sql: `
      DROP TABLE IF EXISTS two_factor_challenges;
      DROP TABLE IF EXISTS recovery_codes;
      DROP TABLE IF EXISTS admin_totp;
      ALTER TABLE users DROP COLUMN auth_epoch;
    `
  },
  {
    version: 32,
    name: 'store_import_errors',
    sql: `
      CREATE TABLE IF NOT EXISTS import_errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        stored_name TEXT NOT NULL,
        folder TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_import_errors_unresolved ON import_errors(resolved_at);
    `
  },
  {
    version: 33,
    name: 'admin_request_budgets',
    sql: `
      CREATE TABLE IF NOT EXISTS request_budgets (
        bucket TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        request_count INTEGER NOT NULL CHECK(request_count BETWEEN 1 AND 1000000),
        blocked_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_request_budgets_window ON request_budgets(window_started_at);
    `
  },
  {
    version: 34,
    name: 'appearance_profiles_and_fonts',
    sql: `
      CREATE TABLE IF NOT EXISTS user_appearance (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        profile TEXT NOT NULL CHECK(length(profile) BETWEEN 2 AND 65536),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_fonts (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL CHECK(length(id) BETWEEN 4 AND 12),
        name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 60),
        ext TEXT NOT NULL CHECK(ext IN ('woff2','woff','ttf','otf')),
        size INTEGER NOT NULL CHECK(size > 0 AND size <= 5242880),
        created_at TEXT NOT NULL,
        PRIMARY KEY(user_id,id)
      );
    `
  },
  {
    version: 35,
    name: 'universal_drop',
    sql: `
      CREATE TABLE IF NOT EXISTS universal_drop_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        token_sealed TEXT NOT NULL,
        label TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        closed_at TEXT,
        allow_multiple INTEGER NOT NULL DEFAULT 1 CHECK(allow_multiple IN (0,1)),
        max_file_bytes INTEGER NOT NULL CHECK(max_file_bytes > 0),
        max_total_bytes INTEGER NOT NULL CHECK(max_total_bytes > 0),
        received_bytes INTEGER NOT NULL DEFAULT 0 CHECK(received_bytes >= 0),
        received_count INTEGER NOT NULL DEFAULT 0 CHECK(received_count >= 0)
      );
      CREATE INDEX IF NOT EXISTS idx_udrop_sessions_user ON universal_drop_sessions(user_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS universal_drop_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES universal_drop_sessions(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        staged_name TEXT NOT NULL UNIQUE,
        original_name TEXT NOT NULL,
        size INTEGER NOT NULL CHECK(size >= 0),
        mime TEXT,
        sender_name TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','failed')),
        file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_udrop_files_session ON universal_drop_files(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_udrop_files_pending ON universal_drop_files(user_id, status);
    `
  },
  {
    version: 36,
    name: 'files_user_trash_created_index',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_files_user_trash_created ON files(user_id, trashed_at, created_at DESC);
    `
  }
];

function checksum(migration) {
  const source = migration.sourceFile
    ? fs.readFileSync(migration.sourceFile, 'utf8')
    : migration.sql ?? migration.up?.toString() ?? '';
  return crypto.createHash('sha256')
    .update(`${migration.version}\0${migration.name}\0${source}`)
    .digest('hex');
}

function assertSupportedVersion(db, migrationList = migrations) {
  validateMigrationList(migrationList);
  const current = db.pragma('user_version', { simple: true });
  const supported = migrationList.at(-1)?.version || 0;
  if (!Number.isSafeInteger(current) || current < 0) {
    throw new Error(`Database schema version ${current} is invalid`);
  }
  if (current > supported) {
    throw new Error(`Database schema version ${current} is newer than supported version ${supported}`);
  }
}

function verifyMigrationState(db, migrationList = migrations, { checkForeignKeys = true } = {}) {
  assertSupportedVersion(db, migrationList);
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    throw new Error('SQLite foreign-key enforcement is disabled');
  }
  const supported = migrationList.at(-1)?.version || 0;
  const version = db.pragma('user_version', { simple: true });
  if (version !== supported) throw new Error(`Database schema version ${version} does not match supported version ${supported}`);
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!exists) throw new Error('Migration ledger is missing');
  const rows = db.prepare('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all();
  const expected = [legacyBaseline, ...migrationList];
  if (rows.length !== expected.length) throw new Error('Migration ledger has a missing or unexpected entry');
  for (let index = 0; index < expected.length; index += 1) {
    const migration = expected[index];
    const row = rows[index];
    if (row.version !== migration.version || !matchesKnownMigration(row, migration)) {
      throw new Error(`Migration ledger integrity failure at version ${row.version}`);
    }
  }
  if (checkForeignKeys) {
    const violations = db.pragma('foreign_key_check');
    if (violations.length) throw new Error(`Database contains ${violations.length} foreign-key violation(s)`);
  }
  return version;
}

function validateMigrationList(migrationList) {
  if (!Array.isArray(migrationList)) throw new TypeError('Migration list must be an array');
  const names = new Set();
  migrationList.forEach((migration, index) => {
    const expectedVersion = index + 1;
    if (!migration || migration.version !== expectedVersion) {
      throw new Error(`Migration definitions must be ordered and contiguous; expected version ${expectedVersion}`);
    }
    if (typeof migration.name !== 'string' || !migration.name.trim() || names.has(migration.name)) {
      throw new Error(`Migration ${expectedVersion} must have a unique non-empty name`);
    }
    names.add(migration.name);
    const hasSql = typeof migration.sql === 'string' && migration.sql.trim().length > 0;
    const hasUp = typeof migration.up === 'function';
    if (hasSql === hasUp) {
      throw new Error(`Migration ${expectedVersion} must define exactly one of sql or up`);
    }
  });
}

function runMigrations(db, migrationList = migrations, { backupDir = null } = {}) {
  db.pragma('foreign_keys = ON');
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  if (foreignKeys !== 1) throw new Error('SQLite foreign-key enforcement is unavailable');

  const supported = migrationList.at(-1)?.version || 0;
  assertSupportedVersion(db, migrationList);
  const current = db.pragma('user_version', { simple: true });
  const ledgerExists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (current > 0 && !ledgerExists) {
    throw new Error(`Database schema version ${current} has no migration ledger; manual recovery is required`);
  }
  let ledgerCount = 0;
  if (ledgerExists) ledgerCount = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count;
  if (backupDir && (current < supported || !ledgerExists || ledgerCount < supported + 1)) {
    createMigrationBackup(db, backupDir, supported);
  }

  const baselinePending = !ledgerExists || !db.prepare('SELECT 1 FROM schema_migrations WHERE version=0').get();
  let schemaChanged = false;
  if (baselinePending) db.pragma('foreign_keys = OFF');
  if (baselinePending && db.pragma('foreign_keys', { simple: true }) !== 0) {
    db.pragma('foreign_keys = ON');
    throw new Error('SQLite foreign-key enforcement could not be disabled for the version-0 table rebuild');
  }
  try {
    db.transaction(() => {
      // Ledger creation belongs to the same transaction as the baseline and
      // all version updates. A failed first migration must leave no partially
      // initialized schema behind.
      db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )`);
      const insert = db.prepare('INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES(?,?,?,?)');
      let currentVersion = db.pragma('user_version', { simple: true });
      let rows = db.prepare('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all();
      let applied = new Set();
      const validateLedger = () => {
        rows = db.prepare('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all();
        applied = new Set();
        for (const row of rows) {
          const migration = row.version === 0 ? legacyBaseline : migrationList.find(item => item.version === row.version);
          if (!migration || !matchesKnownMigration(row, migration)) {
            throw new Error(`Migration ledger integrity failure at version ${row.version}`);
          }
          if (row.version > currentVersion) throw new Error(`Migration ledger is ahead of schema version ${currentVersion}`);
          applied.add(row.version);
        }
        if (currentVersion > 0) {
          for (let version = 1; version <= currentVersion; version += 1) {
            if (!applied.has(version)) throw new Error(`Migration ledger is missing version ${version}`);
          }
        }
      };
      const assertForeignKeys = version => {
        const violations = db.pragma('foreign_key_check');
        if (violations.length) throw new Error(`Migration ${version} would leave ${violations.length} foreign-key violation(s)`);
      };

      validateLedger();
      if (!applied.has(0)) {
        legacyBaseline.up(db);
        schemaChanged = true;
        assertForeignKeys(0);
        insert.run(0, legacyBaseline.name, checksum(legacyBaseline), new Date().toISOString());
        applied.add(0);
      }
      for (const migration of migrationList) {
        if (applied.has(migration.version)) continue;
        if (migration.version !== currentVersion + 1) {
          throw new Error(`Migration sequence has a gap before version ${migration.version}`);
        }
        if (migration.up) migration.up(db);
        else db.exec(migration.sql);
        schemaChanged = true;
        assertForeignKeys(migration.version);
        insert.run(migration.version, migration.name, checksum(migration), new Date().toISOString());
        db.pragma(`user_version = ${migration.version}`);
        currentVersion = migration.version;
        applied.add(migration.version);
      }
      const finalVersion = db.pragma('user_version', { simple: true });
      if (finalVersion !== supported) throw new Error(`Migration state mismatch: expected ${supported}, got ${finalVersion}`);
      rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
      if (rows.length !== finalVersion + 1 || rows.some((row, index) => row.version !== index)) {
        throw new Error(`Migration ledger does not match schema version ${finalVersion}`);
      }
      assertForeignKeys(finalVersion);
      if (schemaChanged) {
        const integrity = db.pragma('integrity_check');
        const failures = integrity.map(row => row.integrity_check).filter(result => result !== 'ok');
        if (integrity.length !== 1 || failures.length) {
          throw new Error(`Migration integrity check failed: ${failures.slice(0, 5).join('; ') || 'unexpected result'}`);
        }
      }
      return finalVersion;
    }).immediate();
  } finally {
    if (baselinePending) db.pragma('foreign_keys = ON');
  }
  if (db.pragma('foreign_keys', { simple: true }) !== 1) {
    throw new Error('SQLite foreign-key enforcement could not be restored after migration');
  }
  return { version: db.pragma('user_version', { simple: true }), applied: migrationList.length };
}

module.exports = { migrations, checksum, assertSupportedVersion, verifyMigrationState, validateMigrationList, runMigrations };
