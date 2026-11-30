#!/usr/bin/env bash
# Isolated shell backup/restore tests. All paths and Docker operations are disposable.
set -Eeuo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-shell-restore-test.XXXXXX")
trap 'rm -rf -- "$TEST_ROOT"' EXIT
PASS=0

[[ -x "$ROOT/deploy/server/backup.sh" ]]
[[ -x "$ROOT/deploy/server/restore.sh" ]]

write_fake_docker() {
  cat > "$1/docker" <<'SH'
#!/bin/sh
case "$1" in
  inspect)
    [ ! -f "$DUMPBOX_TEST_DOCKER_STATE" ] || echo true
    exit 0
    ;;
  compose)
    case " $* " in
      *' stop server '*) rm -f -- "$DUMPBOX_TEST_DOCKER_STATE"; exit 0 ;;
      *' start server '*) : > "$DUMPBOX_TEST_DOCKER_STATE"; exit 0 ;;
      *) exit 0 ;;
    esac
    ;;
esac
exit 0
SH
  chmod +x "$1/docker"
}

write_mv_shim() {
  cat > "$1/mv" <<'SH'
#!/bin/sh
previous=
last=
for arg do previous=$last; last=$arg; done
source=$previous
target=$last
fail_once() {
  if [ ! -e "$DUMPBOX_TEST_FAIL_MARKER" ]; then
    : > "$DUMPBOX_TEST_FAIL_MARKER"
    exit 91
  fi
}
case "${DUMPBOX_TEST_FAIL_STAGE:-}" in
  between-swaps)
    if [ "$source" = "$DUMPBOX_TEST_STORAGE_TARGET" ]; then fail_once; fi
    ;;
  storage-install)
    case "$source" in *restore-stage-*)
      if [ "$target" = "$DUMPBOX_TEST_STORAGE_TARGET" ]; then fail_once; fi
      ;;
    esac
    ;;
  env-commit)
    case "$source" in *.env.restore-stage-*)
      if [ "$target" = "$DUMPBOX_TEST_ENV_FILE" ]; then fail_once; fi
      ;;
    esac
    ;;
esac
if [ "${DUMPBOX_TEST_FAIL_ROLLBACK:-0}" = 1 ] &&
  [ "$target" = "$DUMPBOX_TEST_DATA_TARGET" ]; then
  case "$source" in "$DUMPBOX_TEST_DATA_TARGET".pre-restore-*) exit 92 ;; esac
fi
exec /bin/mv "$@"
SH
  chmod +x "$1/mv"
}

new_case() {
  CASE="$TEST_ROOT/$1"
  mkdir -p "$CASE/bin" "$CASE/server" "$CASE/target-data" "$CASE/target-storage" "$CASE/pack/data" "$CASE/pack/storage"
  write_fake_docker "$CASE/bin"
  write_mv_shim "$CASE/bin"
  DATA_TARGET="$CASE/target-data"
  STORAGE_TARGET="$CASE/target-storage"
  STATE="$CASE/docker-running"
  ENV_FILE="$CASE/server/.env"
  : > "$STATE"
  cat > "$ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=dumpbox-test
DUMPBOX_DATA_DIR=$DATA_TARGET
DUMPBOX_STORAGE_DIR=$STORAGE_TARGET
DUMPBOX_SESSION_SECRET=synthetic-test-value
EOF
  printf 'services:\n  server:\n    image: dumpbox-test\n' > "$CASE/server/docker-compose.yml"
  sqlite3 "$CASE/pack/data/dumpbox.db" 'CREATE TABLE test_items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO test_items(value) VALUES ("restored");'
  printf 'restored-data\n' > "$CASE/pack/data/sentinel.txt"
  printf 'restored-storage\n' > "$CASE/pack/storage/sentinel.txt"
  printf 'DATA_ENTRY=data\nSTORAGE_ENTRY=storage\n' > "$CASE/pack/restore-info"
  # CLI backups store env/compose at archive root; prepare them explicitly.
  # The session secret is intentionally absent from portable archives.
  grep -v '^DUMPBOX_SESSION_SECRET=' "$ENV_FILE" > "$CASE/pack/env"
  cp "$CASE/server/docker-compose.yml" "$CASE/pack/docker-compose.yml"
  tar -czf "$CASE/backup.tar.gz" -C "$CASE/pack" env docker-compose.yml restore-info data storage
  (cd "$CASE" && sha256sum backup.tar.gz > backup.tar.gz.sha256)
  cp "$ROOT/deploy/server/restore.sh" "$CASE/server/restore.sh"
  chmod +x "$CASE/server/restore.sh"
}

restore_case() {
  env PATH="$CASE/bin:$PATH" \
    DUMPBOX_TEST_DOCKER_STATE="$STATE" \
    DUMPBOX_TEST_STORAGE_TARGET="$STORAGE_TARGET" \
    DUMPBOX_TEST_DATA_TARGET="$DATA_TARGET" \
    DUMPBOX_TEST_DATA_ASIDE="$DATA_TARGET.pre-restore-" \
    DUMPBOX_TEST_ENV_FILE="$ENV_FILE" \
    DUMPBOX_TEST_FAIL_MARKER="$CASE/fail-once" \
    DUMPBOX_TEST_FAIL_STAGE="${FAIL_STAGE:-}" \
    DUMPBOX_TEST_FAIL_ROLLBACK="${FAIL_ROLLBACK:-0}" \
    "$CASE/server/restore.sh" --archive "$CASE/backup.tar.gz" --replace "$@"
}

# Exercise the backup producer with a fake container control command.
BACKUP_CASE="$TEST_ROOT/backup"
mkdir -p "$BACKUP_CASE/bin" "$BACKUP_CASE/server" "$BACKUP_CASE/data" "$BACKUP_CASE/storage" "$BACKUP_CASE/home" "$BACKUP_CASE/tmp" "$BACKUP_CASE/backups"
write_fake_docker "$BACKUP_CASE/bin"
: > "$BACKUP_CASE/docker-running"
sqlite3 "$BACKUP_CASE/data/dumpbox.db" 'CREATE TABLE test_items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO test_items(value) VALUES ("backup");'
printf 'backup-file\n' > "$BACKUP_CASE/storage/file.txt"
cat > "$BACKUP_CASE/server/.env" <<EOF
COMPOSE_PROJECT_NAME=dumpbox-test
DUMPBOX_DATA_DIR=$BACKUP_CASE/data
DUMPBOX_STORAGE_DIR=$BACKUP_CASE/storage
DUMPBOX_SESSION_SECRET=synthetic-test-value
EOF
printf 'services:\n  server:\n    image: dumpbox-test\n' > "$BACKUP_CASE/server/docker-compose.yml"
cp "$ROOT/deploy/server/backup.sh" "$BACKUP_CASE/server/backup.sh"
chmod +x "$BACKUP_CASE/server/backup.sh"
env HOME="$BACKUP_CASE/home" TMPDIR="$BACKUP_CASE/tmp" \
  DUMPBOX_BACKUP_DIR="$BACKUP_CASE/backups" \
  DUMPBOX_TEST_DOCKER_STATE="$BACKUP_CASE/docker-running" \
  PATH="$BACKUP_CASE/bin:$PATH" \
  "$BACKUP_CASE/server/backup.sh" > "$BACKUP_CASE/output.log" 2>&1
archive=$(find "$BACKUP_CASE/backups" -maxdepth 1 -type f -name '*.tar.gz' -print -quit)
[[ -n $archive && $(stat -c '%a' "$archive") == 600 ]]
[[ $(stat -c '%a' "$BACKUP_CASE/backups") == 700 ]]
(cd "$BACKUP_CASE/backups" && sha256sum -c "$(basename "$archive").sha256")
backup_hash=$(sha256sum "$archive" | cut -d' ' -f1)
tar -tzf "$archive" | grep -qx data/dumpbox.db
if tar -xzOf "$archive" env | grep -q '^DUMPBOX_SESSION_SECRET='; then
  echo 'FAIL portable backup contains the session secret' >&2; exit 1
fi
[[ -f "$BACKUP_CASE/docker-running" ]]
[[ -z $(find "$BACKUP_CASE/tmp" -mindepth 1 -print -quit) ]]
PASS=$((PASS+1)); echo 'PASS backup permissions, checksum, secret exclusion, database inclusion and cleanup'
echo "Synthetic backup archive SHA-256: $backup_hash"

new_case success
restore_case > "$CASE/output.log" 2>&1
[[ -f "$DATA_TARGET/dumpbox.db" && $(cat "$DATA_TARGET/sentinel.txt") == restored-data ]]
[[ $(cat "$STORAGE_TARGET/sentinel.txt") == restored-storage ]]
[[ $(sqlite3 -readonly "$DATA_TARGET/dumpbox.db" 'PRAGMA integrity_check;') == ok ]]
grep -q '^DUMPBOX_SESSION_SECRET=synthetic-test-value$' "$ENV_FILE"
[[ -f "$STATE" ]]
PASS=$((PASS+1)); echo 'PASS successful restore, SQLite integrity and local secret preservation'

new_case fresh-secret
rm -- "$ENV_FILE"
restore_case --data-dir "$DATA_TARGET" --storage-dir "$STORAGE_TARGET" > "$CASE/output.log" 2>&1
fresh_secret=$(sed -n 's/^DUMPBOX_SESSION_SECRET=//p' "$ENV_FILE" | head -1)
[[ ${#fresh_secret} -ge 32 ]]
PASS=$((PASS+1)); echo 'PASS restore onto a fresh host generates a strong session secret'

for point in between-swaps storage-install env-commit; do
  new_case "$point"
  printf 'old-data\n' > "$DATA_TARGET/sentinel.txt"
  printf 'old-storage\n' > "$STORAGE_TARGET/sentinel.txt"
  FAIL_STAGE=$point
  if restore_case > "$CASE/output.log" 2>&1; then
    echo "FAIL injected $point failure succeeded" >&2; exit 1
  fi
  [[ $(cat "$DATA_TARGET/sentinel.txt") == old-data ]]
  [[ $(cat "$STORAGE_TARGET/sentinel.txt") == old-storage ]]
  grep -q 'DUMPBOX_SESSION_SECRET=synthetic-test-value' "$ENV_FILE"
  [[ -f "$STATE" ]]
  PASS=$((PASS+1)); echo "PASS rollback after $point failure"
done

new_case rollback-failure
printf 'old-data\n' > "$DATA_TARGET/sentinel.txt"
printf 'old-storage\n' > "$STORAGE_TARGET/sentinel.txt"
FAIL_STAGE=storage-install
FAIL_ROLLBACK=1
if restore_case > "$CASE/output.log" 2>&1; then
  echo 'FAIL rollback failure injection succeeded' >&2; exit 1
fi
grep -q 'rollback was incomplete' "$CASE/output.log"
grep -q 'Keep the service stopped' "$CASE/output.log"
[[ ! -f "$STATE" ]]
find "$TEST_ROOT/rollback-failure" -maxdepth 1 -type d -name 'target-data.pre-restore-*' -print -quit | grep -q .
PASS=$((PASS+1)); echo 'PASS failed rollback leaves service stopped with recovery guidance'

new_case corrupt-database
printf 'not a sqlite database\n' > "$CASE/pack/data/dumpbox.db"
tar -czf "$CASE/backup.tar.gz" -C "$CASE/pack" env docker-compose.yml restore-info data storage
(cd "$CASE" && sha256sum backup.tar.gz > backup.tar.gz.sha256)
if restore_case > "$CASE/output.log" 2>&1; then
  echo 'FAIL corrupt database was accepted' >&2; exit 1
fi
[[ -f "$STATE" ]]
PASS=$((PASS+1)); echo 'PASS corrupt database rejected before service stop'

new_case missing-checksum
rm -- "$CASE/backup.tar.gz.sha256"
if restore_case > "$CASE/output.log" 2>&1; then
  echo 'FAIL archive without checksum was accepted' >&2; exit 1
fi
grep -q 'Backup checksum file not found' "$CASE/output.log"
[[ -f "$STATE" ]]
PASS=$((PASS+1)); echo 'PASS archive without checksum rejected before service stop'

echo "Shell backup/restore transaction tests passed: $PASS cases."
