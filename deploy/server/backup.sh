#!/bin/sh
# dumpbox server - consistent backup of config, database and user files.
# The server is stopped briefly so SQLite and staged uploads are quiescent.
set -eu
# The archive holds .env, the database and user files: create every file and
# directory with owner-only permissions from the first moment it exists.
umask 077
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
[ -f "$ENV_FILE" ] || { echo "ERROR: run install.sh first." >&2; exit 1; }

PROJECT=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE" | head -1)
PROJECT=${PROJECT:-dumpbox-server}
DATA_DIR=$(sed -n 's/^DUMPBOX_DATA_DIR=//p' "$ENV_FILE" | head -1)
STORAGE_DIR=$(sed -n 's/^DUMPBOX_STORAGE_DIR=//p' "$ENV_FILE" | head -1)
BACKUP_DIR=${DUMPBOX_BACKUP_DIR:-$HOME/dumpbox-server-backups}
mkdir -p -- "$BACKUP_DIR"
# A pre-existing directory may have been created with looser permissions.
# Restrict it as well, so the archive is never readable by other local users.
chmod 700 -- "$BACKUP_DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
ARCHIVE="$BACKUP_DIR/dumpbox-server-backup-$STAMP.tar.gz"
CONTAINER="$PROJECT-server"

[ ! -e "$ARCHIVE" ] || { echo "ERROR: backup archive already exists: $ARCHIVE" >&2; exit 1; }

was_running=false
if docker inspect --format '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
  was_running=true
fi
restart_on_exit=false
archive_started=false
success=false
tmpdir=
cleanup_tmp() {
  if [ -n "$tmpdir" ]; then
    chmod -R u+rwX "$tmpdir" 2>/dev/null || true
    rm -rf -- "$tmpdir" 2>/dev/null || true
    tmpdir=
  fi
}
cleanup() {
  status=$?
  cleanup_tmp
  if [ "$archive_started" = true ] && [ "$success" != true ]; then
    # Remove only the partial archive this run created; never touch a
    # pre-existing backup.
    rm -f -- "$ARCHIVE" "$ARCHIVE.sha256"
    echo "ERROR: backup failed; incomplete archive removed: $ARCHIVE" >&2
  fi
  if [ "$restart_on_exit" = true ] && [ "$was_running" = true ]; then
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" start server >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if [ "$was_running" = true ]; then
  echo "Stopping the server briefly for a consistent backup..."
  restart_on_exit=true
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" stop server >/dev/null
else
  restart_on_exit=true
fi

tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-backup.XXXXXX")
chmod 700 -- "$tmpdir"
# The session secret is deliberately excluded from portable backups, matching
# the Server Console backup policy. restore.sh preserves the local secret (or
# generates a fresh one on a clean host).
grep -v '^DUMPBOX_SESSION_SECRET=' "$ENV_FILE" > "$tmpdir/env" || [ $? -eq 1 ]
printf '# DUMPBOX_SESSION_SECRET intentionally excluded; restore preserves a local secret or generates a fresh one.\n' >> "$tmpdir/env"
cp -p -- "$COMPOSE_FILE" "$tmpdir/docker-compose.yml"
# Both files may contain secrets; do not rely on their original modes.
chmod 600 -- "$tmpdir/env" "$tmpdir/docker-compose.yml"
data_base=$(basename -- "$DATA_DIR")
storage_base=$(basename -- "$STORAGE_DIR")
[ "$data_base" != "$storage_base" ] || { echo "ERROR: data and storage directories must have different names for backup/restore." >&2; exit 1; }
printf 'DATA_ENTRY=%s\nSTORAGE_ENTRY=%s\n' "$data_base" "$storage_base" > "$tmpdir/restore-info"
chmod 600 -- "$tmpdir/restore-info"

archive_started=true
tar -czf "$ARCHIVE" \
  -C "$tmpdir" env docker-compose.yml restore-info \
  -C "$(dirname -- "$DATA_DIR")" "$data_base" \
  -C "$(dirname -- "$STORAGE_DIR")" "$storage_base"
# Restrict immediately after creation, before the checksum manifest is written.
chmod 600 -- "$ARCHIVE"
(cd "$BACKUP_DIR" && sha256sum "$(basename -- "$ARCHIVE")" > "$ARCHIVE.sha256")
chmod 600 -- "$ARCHIVE.sha256"
cleanup_tmp
success=true
echo "Backup created: $ARCHIVE"
echo "SHA-256 manifest: $ARCHIVE.sha256"
echo "The session secret is not included; restore keeps the local secret or generates a fresh one."
