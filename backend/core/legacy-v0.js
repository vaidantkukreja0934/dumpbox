'use strict';

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
}

function addColumn(db, table, name, declaration) {
  if (!columns(db, table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
}

function migrateFolderPathUniqueness(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='folders'").get();
  if (/\bpath\s+TEXT\s+UNIQUE\b/i.test(row?.sql || '')) {
    db.exec(`
      CREATE TABLE folders_new(
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id)
      );
      INSERT INTO folders_new(id,name,path,created_at,user_id)
        SELECT id,name,path,created_at,user_id FROM folders;
      DROP TABLE folders;
      ALTER TABLE folders_new RENAME TO folders;
    `);
  }

  const duplicate = db.prepare(`SELECT user_id,path,COUNT(*) AS count FROM folders
    GROUP BY user_id,path HAVING COUNT(*) > 1 LIMIT 1`).get();
  if (duplicate) throw new Error(`Cannot migrate folders: duplicate path for owner ${duplicate.user_id ?? 'unassigned'}`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_folders_path ON folders(path)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_user_path ON folders(user_id,path)');
}

/**
 * Adopt and normalize a pre-ledger user_version=0 DumpBox database.
 * Every change is additive or a key-preserving table rebuild. Existing rows
 * are never deleted or reassigned. This runs inside the migration runner's
 * BEGIN IMMEDIATE transaction with foreign-key enforcement temporarily off
 * only for the folders table rebuild, then validates all references before
 * commit.
 */
function migrateLegacyV0(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY,
      username TEXT UNIQUE,
      password TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files(
      id INTEGER PRIMARY KEY,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT,
      created_at TEXT NOT NULL,
      trashed_at TEXT,
      folder TEXT DEFAULT 'All Files',
      user_id INTEGER REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS folders(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id)
    );
  `);

  for (const [name, declaration] of [
    ['avatar', 'TEXT'],
    ['role', "TEXT NOT NULL DEFAULT 'USER'"],
    ['enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['quota_bytes', 'INTEGER NOT NULL DEFAULT 53687091200'],
    ['created_at', 'TEXT'],
    ['last_login', 'TEXT']
  ]) addColumn(db, 'users', name, declaration);
  addColumn(db, 'files', 'user_id', 'INTEGER REFERENCES users(id)');
  addColumn(db, 'folders', 'user_id', 'INTEGER REFERENCES users(id)');

  db.exec(`
    CREATE TABLE IF NOT EXISTS shares(
      id INTEGER PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      file_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      password_hash TEXT,
      max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,
      one_time INTEGER NOT NULL DEFAULT 0,
      revoked_at TEXT,
      FOREIGN KEY(file_id) REFERENCES files(id)
    );
    CREATE TABLE IF NOT EXISTS folder_shares(
      id INTEGER PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      folder_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      password_hash TEXT,
      max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,
      one_time INTEGER NOT NULL DEFAULT 0,
      revoked_at TEXT,
      FOREIGN KEY(folder_id) REFERENCES folders(id)
    );
    CREATE TABLE IF NOT EXISTS share_bundles(
      id INTEGER PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      password_hash TEXT,
      max_downloads INTEGER,
      download_count INTEGER NOT NULL DEFAULT 0,
      one_time INTEGER NOT NULL DEFAULT 0,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS share_bundle_items(
      id INTEGER PRIMARY KEY,
      bundle_id INTEGER NOT NULL,
      item_type TEXT NOT NULL CHECK(item_type IN ('file','folder')),
      file_id INTEGER,
      folder_id INTEGER,
      FOREIGN KEY(bundle_id) REFERENCES share_bundles(id),
      FOREIGN KEY(file_id) REFERENCES files(id),
      FOREIGN KEY(folder_id) REFERENCES folders(id)
    );
    CREATE TABLE IF NOT EXISTS drop_rooms(
      id INTEGER PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY(created_by) REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS drop_room_files(
      id INTEGER PRIMARY KEY,
      room_id INTEGER NOT NULL,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(room_id) REFERENCES drop_rooms(id) ON DELETE CASCADE
    );
  `);

  addColumn(db, 'share_bundles', 'user_id', 'INTEGER REFERENCES users(id)');
  addColumn(db, 'shares', 'created_by', 'INTEGER REFERENCES users(id)');
  addColumn(db, 'folder_shares', 'created_by', 'INTEGER REFERENCES users(id)');

  db.exec(`
    UPDATE users SET role='USER' WHERE role IS NULL OR role='';
    UPDATE users SET enabled=1 WHERE enabled IS NULL;
    UPDATE users SET quota_bytes=53687091200 WHERE quota_bytes IS NULL OR quota_bytes<=0;
    UPDATE files SET folder='' WHERE folder='All Files';
    CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder);
    CREATE INDEX IF NOT EXISTS idx_share_bundle_items_bundle ON share_bundle_items(bundle_id);
    CREATE INDEX IF NOT EXISTS idx_drop_room_files_room ON drop_room_files(room_id);
    CREATE INDEX IF NOT EXISTS idx_drop_rooms_expires ON drop_rooms(expires_at);
  `);
  migrateFolderPathUniqueness(db);
}

module.exports = { migrateLegacyV0 };
