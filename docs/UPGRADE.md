# Upgrade reference — manual source install (developers)

> **Developer reference only.** Supported new users update their server with
> `./upgrade.sh` from the Docker/Compose ZIP bundle — see
> [Updates and rollback](UPDATES-AND-ROLLBACK.md). This page describes the
> manual Node/systemd source deployment kept for contributors and advanced
> operators.

## Philosophy

A dumpbox upgrade replaces the **application code only**. The database,
storage, settings, session secrets, and user files are never part of the
release archive and are never overwritten. By default the data and storage
directories are *inside* the install directory (`$APP_DIR/data` and
`$APP_DIR/storage`); production deployments should relocate them with
`DUMPBOX_DATA_DIR` / `DUMPBOX_STORAGE_DIR`. Upgrades are safe when the old
data/storage directories are preserved and the new service points at them.

## 1. Preflight

Run the read-only preflight to verify the deployment is upgrade-ready:

```bash
node scripts/preflight-upgrade.js --data-dir /path/to/data \
  --storage-dir /path/to/storage
```

It checks: Node version, data/storage writability, free disk space, database
readability + integrity (`PRAGMA integrity_check`), schema version, and backup
directory writability. Exit `0` = ready; `1` = a blocker was found (fix it
before upgrading). Use `--json` for machine-readable output.

## 2. Back up

Always take a backup before upgrading (see
`docs/BACKUP-RESTORE.md`). At minimum:

- Stop the service.
- Copy the **data directory** (SQLite DB, settings, migration backups) and the
  **storage directory** (active/trash/rooms) to a separate location, or use
  the built-in backup/restore flow from Server Admin.

## 3. Upgrade

```bash
# 1. Stop the service (systemd user unit):
systemctl --user stop dumpbox.service

# 2. Install the new release into a NEW directory (never overwrite the old one):
DUMPBOX_INSTALL_DIR="$HOME/dumpbox-new" bash install.sh

# 3. Point the new service at your existing data/storage (edit the unit):
systemctl --user edit --full dumpbox.service
#   Environment=DUMPBOX_DATA_DIR=/path/to/data
#   Environment=DUMPBOX_STORAGE_DIR=/path/to/storage

# 4. Start and verify:
systemctl --user start dumpbox.service
curl -fsS http://127.0.0.1:3070/api/v1/session
```

The new install directory already contains a one-time
`.dumpbox-initialize` marker created by `install.sh`, but when you repoint the
unit at an existing data directory the existing database is authoritative: no
new database or storage tree is created. Migrations run automatically on the
first boot of the new version. The migration engine is idempotent,
transactional, and creates backups before structural changes; an interrupted
migration rolls back and is retried on the next start. If a migration fails,
downgrade to the previous application **without restoring data** (the DB
remains at the previous schema until the migration commits).

## 4. Rollback

Because data is untouched, rollback = keep the old app directory and start it
against the same data directory. The old server will refuse to run if the
database has already migrated to a higher schema (forward compatibility is not
guaranteed). In that case: restore the data directory from the backup taken in
step 2, then start the old app.

## 5. Recovery procedures

- **Lost/corrupt database:** restore the SQLite file (and `-wal`/`-shm`,
  if present) from backup. The server opens in read-write mode; run
  `node scripts/preflight-upgrade.js` first to verify integrity.
- **Interrupted upgrade:** the server is transactional; on boot it resumes or
  rolls back pending migrations. Check the application log for a
  `migration failed; rolled back` line; correct the cause, then restart.
- **Interrupted first boot (new install):** if the very first boot stops after
  the database was created but before the marker was consumed, startup reports
  `INIT_LOCKED` or `STORAGE_NOT_FRESH`. Do not delete the database. Stop the
  service, remove only `.dumpbox-init.lock` and `.dumpbox-initialize` from the
  data directory, verify that `dumpbox.db` is intact and that
  `storage/active`, `storage/trash` and `storage/rooms` exist (create empty
  directories if they do not), then start again. If the database is empty or
  corrupt, restore it from backup; if no backup exists and the instance has no
  data, remove the partial database and relocation files, then create a new
  one-time marker as described below.
- **Forgotten data dir:** the service fails fast at boot if the configured
  data directory, database or storage tree is missing. It never creates an
  empty replacement instance. Restore the original paths from backup, or, for
  a genuinely new installation only, explicitly create a one-time marker with
  `node scripts/mark-fresh-install.js --data-dir DIR --storage-dir DIR` after
  verifying that both targets are empty.
- **Corrupt settings:** `server-settings.json` is read atomically; a corrupt
  file is rejected and reported rather than silently reset.

## Secrets

Session secrets (`DUMPBOX_SESSION_SECRET`) live in the service unit or
environment, never in the data directory. Preserve them across upgrades so
existing sessions/files stay valid; if you rotate them, users must log in
again (files are unaffected).
