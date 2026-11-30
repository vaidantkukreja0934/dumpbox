#!/bin/sh
# Restore a DumpBox CLI backup transactionally. Failed commits are rolled back
# and a service is never started while data/configuration may be inconsistent.
set -eu
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"

fail() { echo "ERROR: $*" >&2; exit 1; }
usage() {
  echo "Usage: $0 --archive FILE [--data-dir DIR] [--storage-dir DIR] [--replace]" >&2
  echo "  --replace moves existing non-empty data/storage directories aside." >&2
  exit 2
}

ARCHIVE=
DATA_DIR=
STORAGE_DIR=
REPLACE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --archive) [ "$#" -ge 2 ] || usage; ARCHIVE=$2; shift 2 ;;
    --data-dir) [ "$#" -ge 2 ] || usage; DATA_DIR=$2; shift 2 ;;
    --storage-dir) [ "$#" -ge 2 ] || usage; STORAGE_DIR=$2; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    -h|--help) usage ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[ -n "$ARCHIVE" ] || usage
[ -f "$ARCHIVE" ] || fail "Backup archive not found: $ARCHIVE"

[ -f "$ARCHIVE.sha256" ] || fail "Backup checksum file not found: $ARCHIVE.sha256"
(cd "$(dirname -- "$ARCHIVE")" && sha256sum -c "$(basename -- "$ARCHIVE.sha256")" >/dev/null) ||
  fail "SHA-256 verification failed for $ARCHIVE"

if [ -z "$DATA_DIR" ] || [ -z "$STORAGE_DIR" ]; then
  [ -f "$ENV_FILE" ] || fail "No local config; pass --data-dir and --storage-dir explicitly."
  [ -n "$DATA_DIR" ] || DATA_DIR=$(sed -n 's/^DUMPBOX_DATA_DIR=//p' "$ENV_FILE" | head -1)
  [ -n "$STORAGE_DIR" ] || STORAGE_DIR=$(sed -n 's/^DUMPBOX_STORAGE_DIR=//p' "$ENV_FILE" | head -1)
fi
for path in "$DATA_DIR" "$STORAGE_DIR"; do
  case "$path" in /*) : ;; *) fail "Data and storage directories must be absolute." ;; esac
  case "$path" in *'/../'*|*/..|*'/./'*) fail "Directory paths must be normalized absolute paths." ;; esac
  case "$path" in *[!A-Za-z0-9_./-]*) fail "Directory paths may contain only letters, numbers, dot, underscore, slash and hyphen." ;; esac
done
[ "$DATA_DIR" != "$STORAGE_DIR" ] || fail "Data and storage directories must differ."
case "$DATA_DIR/" in "$STORAGE_DIR/"*) fail "Data and storage directories must not contain one another." ;; esac
case "$STORAGE_DIR/" in "$DATA_DIR/"*) fail "Data and storage directories must not contain one another." ;; esac
command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 is required on the restore host for database integrity checks. Install it with your package manager (for example: sudo apt install sqlite3) before running restore; DumpBox does not install host packages."

# Extract into a private temporary directory. No live path is changed here.
tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-restore.XXXXXX")
cleanup_tmp() { [ -z "${tmpdir:-}" ] || rm -rf -- "$tmpdir" 2>/dev/null || true; }
DATA_STAGE=
STORAGE_STAGE=
ENV_STAGE=
COMPOSE_STAGE=
ENV_ASIDE_TMP=
cleanup_staging() {
  for path in "$DATA_STAGE" "$STORAGE_STAGE" "$ENV_STAGE" "$COMPOSE_STAGE" "$ENV_ASIDE_TMP"; do
    [ -z "$path" ] || rm -rf -- "$path" 2>/dev/null || true
  done
  cleanup_tmp
}
trap cleanup_staging EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
tar -xzf "$ARCHIVE" -C "$tmpdir" || fail "Could not extract backup archive: $ARCHIVE"
[ -f "$tmpdir/restore-info" ] || fail 'Archive has no restore-info file.'
[ -f "$tmpdir/env" ] || fail 'Archive has no saved environment file.'
[ -f "$tmpdir/docker-compose.yml" ] || fail 'Archive has no Compose file.'
data_entry=$(sed -n 's/^DATA_ENTRY=//p' "$tmpdir/restore-info" | head -1)
storage_entry=$(sed -n 's/^STORAGE_ENTRY=//p' "$tmpdir/restore-info" | head -1)
for entry in "$data_entry" "$storage_entry"; do
  case "$entry" in ''|.|..|*..*|/*|*/*) fail "Unsafe archive entry name." ;; esac
  [ -d "$tmpdir/$entry" ] || fail 'Archive is missing a required data directory.'
done
[ "$data_entry" != "$storage_entry" ] || fail 'Archive data and storage entries must differ.'
[ -f "$tmpdir/$data_entry/dumpbox.db" ] || fail 'Archive has no DumpBox database.'

integrity=$(sqlite3 -readonly -batch -bail "$tmpdir/$data_entry/dumpbox.db" 'PRAGMA integrity_check;') ||
  fail 'SQLite integrity check could not read the restored database.'
[ "$integrity" = ok ] || fail 'SQLite integrity check failed for the restored database.'
foreign_keys=$(sqlite3 -readonly -batch -bail "$tmpdir/$data_entry/dumpbox.db" 'PRAGMA foreign_key_check;') ||
  fail 'SQLite foreign-key check could not read the restored database.'
[ -z "$foreign_keys" ] || fail 'SQLite foreign-key check failed for the restored database.'

if [ -f "$ENV_FILE" ]; then
  project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE" | head -1)
else
  project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$tmpdir/env" | head -1)
fi
project=${project:-dumpbox-server}
container="$project-server"
was_running=false
if docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null | grep -q true; then
  was_running=true
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
DATA_STAGE="$DATA_DIR.restore-stage-$stamp"
STORAGE_STAGE="$STORAGE_DIR.restore-stage-$stamp"
DATA_ASIDE="$DATA_DIR.pre-restore-$stamp"
STORAGE_ASIDE="$STORAGE_DIR.pre-restore-$stamp"
DATA_FAILED="$DATA_DIR.restore-failed-$stamp"
STORAGE_FAILED="$STORAGE_DIR.restore-failed-$stamp"
ENV_STAGE="$DIR/.env.restore-stage-$stamp"
ENV_ASIDE="$DIR/.env.pre-restore-$stamp"
ENV_ASIDE_TMP="$DIR/.env.pre-restore-$stamp.tmp"
COMPOSE_STAGE="$DIR/docker-compose.restore-stage-$stamp"
COMPOSE_FAILED="$DIR/docker-compose.restore-failed-$stamp"
COMPOSE_CREATED=false

for path in "$DATA_STAGE" "$STORAGE_STAGE" "$DATA_ASIDE" "$STORAGE_ASIDE" \
  "$DATA_FAILED" "$STORAGE_FAILED" "$ENV_STAGE" "$ENV_ASIDE" \
  "$ENV_ASIDE_TMP" "$COMPOSE_STAGE" "$COMPOSE_FAILED"; do
  [ ! -e "$path" ] && [ ! -L "$path" ] || fail "Restore staging path already exists: $path"
done
for live in "$DATA_DIR" "$STORAGE_DIR"; do
  [ ! -L "$live" ] || fail "Refusing to replace a symlink target: $live"
  [ ! -e "$live" ] || [ -d "$live" ] || fail "Restore target is not a directory: $live"
  if [ -d "$live" ] && [ -n "$(find "$live" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ] && [ "$REPLACE" != 1 ]; then
    fail "Target is not empty: $live. Re-run with --replace to preserve it aside."
  fi
done

mkdir -p -- "$(dirname -- "$DATA_DIR")" "$(dirname -- "$STORAGE_DIR")"
mkdir -m 700 -- "$DATA_STAGE" "$STORAGE_STAGE"
cp -a -- "$tmpdir/$data_entry/." "$DATA_STAGE/"
cp -a -- "$tmpdir/$storage_entry/." "$STORAGE_STAGE/"
sqlite3 -readonly -batch -bail "$DATA_STAGE/dumpbox.db" 'PRAGMA integrity_check;' | grep -qx ok ||
  fail 'Staged database failed its integrity check.'
[ -z "$(sqlite3 -readonly -batch -bail "$DATA_STAGE/dumpbox.db" 'PRAGMA foreign_key_check;')" ] ||
  fail 'Staged database failed its foreign-key check.'

# Portable backups never carry the session secret. Preserve the local secret
# when restoring onto an existing install; otherwise generate a fresh one.
RESTORE_SECRET=
if [ -f "$ENV_FILE" ]; then
  RESTORE_SECRET=$(sed -n 's/^DUMPBOX_SESSION_SECRET=//p' "$ENV_FILE" | head -1)
fi
if [ -z "$RESTORE_SECRET" ]; then
  if command -v openssl >/dev/null 2>&1; then
    RESTORE_SECRET=$(openssl rand -base64 48)
  elif command -v node >/dev/null 2>&1; then
    RESTORE_SECRET=$(node -e "process.stdout.write(require('crypto').randomBytes(48).toString('base64url'))")
  else
    fail 'Restore needs openssl or node to generate a fresh session secret.'
  fi
fi
[ -n "$RESTORE_SECRET" ] || fail 'Could not determine a session secret for the restored configuration.'

# Rewrite restored paths to the selected restore targets so Compose will use
# the directories that this transaction commits.
awk -v data="$DATA_DIR" -v storage="$STORAGE_DIR" -v secret="$RESTORE_SECRET" '
  BEGIN { d=0; s=0 }
  /^DUMPBOX_DATA_DIR=/ { print "DUMPBOX_DATA_DIR=" data; d=1; next }
  /^DUMPBOX_STORAGE_DIR=/ { print "DUMPBOX_STORAGE_DIR=" storage; s=1; next }
  /^DUMPBOX_SESSION_SECRET=/ { next }
  { print }
  END {
    if (!d) print "DUMPBOX_DATA_DIR=" data
    if (!s) print "DUMPBOX_STORAGE_DIR=" storage
    print "DUMPBOX_SESSION_SECRET=" secret
  }
' "$tmpdir/env" > "$ENV_STAGE"
chmod 600 -- "$ENV_STAGE"
if [ ! -f "$COMPOSE_FILE" ]; then
  cp -p -- "$tmpdir/docker-compose.yml" "$COMPOSE_STAGE"
fi

service_stopped=false
restore_ok=false
rollback_failed=false
cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [ "$restore_ok" != true ]; then
    rollback_config
    rollback_directory "$STORAGE_DIR" "$STORAGE_STAGE" "$STORAGE_ASIDE" "$STORAGE_FAILED"
    rollback_directory "$DATA_DIR" "$DATA_STAGE" "$DATA_ASIDE" "$DATA_FAILED"
    if [ "$rollback_failed" = true ]; then
      echo 'ERROR: rollback was incomplete; the service will remain STOPPED.' >&2
      echo "Recovery paths: prior env=$ENV_ASIDE; prior data=$DATA_ASIDE; prior storage=$STORAGE_ASIDE; staged data=$DATA_STAGE; staged storage=$STORAGE_STAGE; failed data=$DATA_FAILED; failed storage=$STORAGE_FAILED; staged env=$ENV_STAGE" >&2
      echo 'Keep the service stopped. Inspect these paths, restore the saved prior env/data/storage to their original locations, then verify SQLite integrity and start DumpBox manually.' >&2
    elif [ "$was_running" = true ] && [ "$service_stopped" = true ]; then
      if ! docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" start server >/dev/null; then
        echo 'ERROR: rollback completed, but the previous service could not be restarted.' >&2
        status=1
      fi
    fi
  elif [ "$was_running" = true ] && [ "$service_stopped" = true ]; then
    if ! docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" start server >/dev/null; then
      echo 'ERROR: restore committed, but the service could not be restarted.' >&2
      status=1
    fi
  fi
  if [ "$rollback_failed" != true ]; then
    rm -rf -- "$DATA_STAGE" "$STORAGE_STAGE" "$ENV_STAGE" "$COMPOSE_STAGE" "$ENV_ASIDE_TMP" 2>/dev/null || true
  fi
  cleanup_tmp
  exit "$status"
}

rollback_directory() {
  live=$1 stage=$2 aside=$3 failed=$4
  if [ -e "$aside" ]; then
    if [ -e "$live" ]; then
      if ! mv -- "$live" "$failed"; then rollback_failed=true; return; fi
    fi
    if ! mv -- "$aside" "$live"; then rollback_failed=true; fi
  elif [ ! -e "$stage" ] && [ -e "$live" ]; then
    if ! mv -- "$live" "$failed"; then rollback_failed=true; fi
  fi
}

rollback_config() {
  if [ -e "$ENV_ASIDE" ]; then
    if ! mv -f -- "$ENV_ASIDE" "$ENV_FILE"; then rollback_failed=true; fi
  elif [ ! -e "$ENV_STAGE" ] && [ -e "$ENV_FILE" ]; then
    # The config did not exist before the transaction.
    rm -f -- "$ENV_FILE" || rollback_failed=true
  fi
  if [ "$COMPOSE_CREATED" = true ] && [ -e "$COMPOSE_FILE" ]; then
    if ! mv -- "$COMPOSE_FILE" "$COMPOSE_FAILED"; then rollback_failed=true; fi
  fi
}

trap cleanup EXIT
if [ "$was_running" = true ]; then
  # Set before the stop command so cleanup also handles a partially successful stop.
  service_stopped=true
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" stop server >/dev/null ||
    fail 'Could not stop the running server before restore.'
fi

install_directory() {
  live=$1 stage=$2 aside=$3
  if [ -e "$live" ]; then
    mv -- "$live" "$aside"
    echo "Existing directory kept at: $aside"
  fi
  mv -- "$stage" "$live"
}
install_directory "$DATA_DIR" "$DATA_STAGE" "$DATA_ASIDE"
install_directory "$STORAGE_DIR" "$STORAGE_STAGE" "$STORAGE_ASIDE"

# Replace config only after both trees are in place. Its old copy remains
# available until this transaction succeeds.
if [ -f "$ENV_FILE" ]; then
  cp -p -- "$ENV_FILE" "$ENV_ASIDE_TMP"
  chmod 600 -- "$ENV_ASIDE_TMP"
  mv -- "$ENV_ASIDE_TMP" "$ENV_ASIDE"
fi
mv -f -- "$ENV_STAGE" "$ENV_FILE"
if [ ! -f "$COMPOSE_FILE" ]; then
  COMPOSE_CREATED=true
  mv -- "$COMPOSE_STAGE" "$COMPOSE_FILE"
fi

# Verify the committed database before permitting service startup.
sqlite3 -readonly -batch -bail "$DATA_DIR/dumpbox.db" 'PRAGMA integrity_check;' | grep -qx ok ||
  fail 'Committed database failed its integrity check.'
[ -z "$(sqlite3 -readonly -batch -bail "$DATA_DIR/dumpbox.db" 'PRAGMA foreign_key_check;')" ] ||
  fail 'Committed database failed its foreign-key check.'
[ -d "$DATA_DIR" ] && [ -d "$STORAGE_DIR" ] || fail 'Committed restore directories are missing.'
restore_ok=true
echo 'Restore committed; SQLite integrity and foreign-key checks passed.'
echo "Data: $DATA_DIR"
echo "Storage: $STORAGE_DIR"
echo "Previous data, when present, remains at: $DATA_ASIDE  $STORAGE_ASIDE"
