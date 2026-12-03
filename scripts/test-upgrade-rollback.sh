#!/usr/bin/env bash
# Offline regression tests for the guided upgrade's rollback path.
# External commands (docker, backup.sh, restore.sh) are stubbed: no daemon,
# no real image, no user data is touched. The test asserts that a failed
# upgrade re-tags the previous image to the active reference, restores data
# through restore.sh, recreates the container with that image, checks health
# again, and retains the previous image for manual recovery.
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-upgrade-test.XXXXXX")
trap 'rm -rf -- "$TEST_ROOT"' EXIT
BIN="$TEST_ROOT/bin"
mkdir -p "$BIN"

pass() { echo "ok - $*"; }
check() {
  local desc=$1
  shift
  if "$@"; then pass "$desc"; else echo "FAIL - $desc" >&2; exit 1; fi
}

# ----------------------------------------------------------------- test bundle
BUNDLE="$TEST_ROOT/bundle"
mkdir -p "$BUNDLE"
cp "$ROOT/deploy/server/upgrade.sh" "$BUNDLE/upgrade.sh"
cat > "$BUNDLE/.env" <<EOF
COMPOSE_PROJECT_NAME=dumpbox-server
DUMPBOX_SERVER_IMAGE=dumpbox/server:1.0.0
DUMPBOX_DATA_DIR=$TEST_ROOT/data
DUMPBOX_STORAGE_DIR=$TEST_ROOT/storage
EOF

# Record every command invocation for assertions.
export DOCKER_CALLS="$TEST_ROOT/docker.calls"
export COMPOSE_CALLS="$TEST_ROOT/compose.calls"
export BACKUP_CALLS="$TEST_ROOT/backup.calls"
export RESTORE_CALLS="$TEST_ROOT/restore.calls"
export HEALTH_COUNT="$TEST_ROOT/health.count"
: > "$DOCKER_CALLS"; : > "$COMPOSE_CALLS"; : > "$BACKUP_CALLS"; : > "$RESTORE_CALLS"

cat > "$BIN/docker" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_CALLS"
cmd=$1
case "$cmd" in
  image)
    sub=$2
    case "$sub" in
      inspect)
        if printf '%s\n' "$3" | grep -q ':previous$'; then
          [ "${PREVIOUS_IMAGE_MISSING:-0}" = 1 ] && exit 1
          exit 0
        fi
        # Active image exists before the upgrade; a deliberately missing active
        # image before upgrade can be simulated with ACTIVE_IMAGE_MISSING=1.
        [ "${ACTIVE_IMAGE_MISSING:-0}" = 1 ] && exit 1
        exit 0 ;;
      tag) exit 0 ;;
      rm) exit 0 ;;
    esac ;;
  inspect)
    # Container health: HEALTH_STATE=healthy -> always healthy (good upgrade).
    # Otherwise the first check (the upgrade) is unhealthy and later checks
    # (rollback + diagnostics) are healthy, proving the rollback took effect.
    if [ "${HEALTH_STATE:-unhealthy}" = healthy ]; then
      echo healthy
    else
      [ -f "$HEALTH_COUNT" ] || : > "$HEALTH_COUNT"
      n=$(wc -l < "$HEALTH_COUNT")
      echo "$n" >> "$HEALTH_COUNT"
      if [ "$n" -eq 0 ]; then echo unhealthy; else echo healthy; fi
    fi
    exit 0 ;;
  compose)
    shift
    printf '%s\n' "$*" >> "$COMPOSE_CALLS"
    # Last token is the compose action (build/up/logs); option values like
    # --env-file <path> must not be mistaken for the action.
    eval "set -- $*"
    while [ "$#" -gt 1 ]; do shift; done
    action=$1
    case "$action" in
      build) exit 0 ;;
      up) exit 0 ;;
      logs) echo "stub log line"; exit 0 ;;
      *) exit 0 ;;
    esac ;;
esac
exit 0
STUB

# upgrade.sh invokes "$DIR/backup.sh" and "$DIR/restore.sh" directly, so the
# stubs must live in the bundle directory (not just on PATH).
cat > "$BUNDLE/backup.sh" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$BACKUP_CALLS"
exit 0
STUB

cat > "$BUNDLE/restore.sh" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$RESTORE_CALLS"
[ "${RESTORE_FAIL:-0}" = 1 ] && exit 9
exit 0
STUB

chmod +x "$BIN/docker" "$BUNDLE/backup.sh" "$BUNDLE/restore.sh"
export PATH="$BIN:$PATH"

# backup.sh creates a timestamped archive in BACKUP_DIR; create a stand-in so
# upgrade.sh's "newest archive" lookup finds a real file.
BACKUP_DIR="$TEST_ROOT/backups"
mkdir -p "$BACKUP_DIR"
export DUMPBOX_BACKUP_DIR="$BACKUP_DIR"
printf 'stub' > "$BACKUP_DIR/dumpbox-server-backup-stub.tar.gz"

run_upgrade() {
  rm -f -- "$HEALTH_COUNT"
  HEALTH_STATE=${1:-unhealthy} \
  DUMPBOX_BACKUP_DIR="$BACKUP_DIR" \
  sh "$BUNDLE/upgrade.sh" > "$TEST_ROOT/upgrade.out" 2> "$TEST_ROOT/upgrade.err" && rc=0 || rc=$?
  UPGRADE_RC=$rc
}

# ------------------------------------------------------- case 1: failed upgrade
run_upgrade unhealthy
check "failed upgrade exits non-zero" test "$UPGRADE_RC" -ne 0
check "backup ran before the upgrade" test -s "$BACKUP_CALLS"
check "previous image was tagged from the active image" \
  grep -q '^tag dumpbox/server:1.0.0 dumpbox/server:previous$' "$DOCKER_CALLS"
check "previous image was restored to the active reference" \
  grep -q '^tag dumpbox/server:previous dumpbox/server:1.0.0$' "$DOCKER_CALLS"
check "data was restored through restore.sh" \
  grep -q -- '--archive .* --replace' "$RESTORE_CALLS"
check "server was recreated with the restored image" \
  grep -q -- ' up -d --force-recreate --no-deps server$' "$COMPOSE_CALLS"
check "rollback health was checked again" \
  test "$(grep -c '^inspect ' "$DOCKER_CALLS")" -ge 2
check "previous image was never deleted" \
  bash -c "! grep -q '^image rm' '$DOCKER_CALLS'"
check "failed upgrade restores the legacy .env image tag" \
  grep -q '^DUMPBOX_SERVER_IMAGE=dumpbox/server:1.0.0$' "$BUNDLE/.env"

# ------------------------------------------------------ case 2: healthy upgrade
: > "$DOCKER_CALLS"; : > "$COMPOSE_CALLS"; : > "$RESTORE_CALLS"; : > "$BACKUP_CALLS"
run_upgrade healthy
check "healthy upgrade exits zero" test "$UPGRADE_RC" -eq 0
check "healthy upgrade still preserves the previous image" \
  grep -q '^tag dumpbox/server:1.0.0 dumpbox/server:previous$' "$DOCKER_CALLS"
check "healthy upgrade does not overwrite the active image" \
  bash -c "! grep -q '^tag dumpbox/server:previous dumpbox/server:1.0.0$' '$DOCKER_CALLS'"
check "healthy upgrade does not restore data" test ! -s "$RESTORE_CALLS"
check "healthy upgrade does not force-recreate the container" \
  bash -c "! grep -q -- '--force-recreate' '$COMPOSE_CALLS'"
check "healthy upgrade migrates the legacy .env image tag to the new release tag" \
  grep -q '^DUMPBOX_SERVER_IMAGE=dumpbox/server:1.1.1$' "$BUNDLE/.env"

# -------------------------------------- case 4: custom pinned image stays pinned
: > "$DOCKER_CALLS"; : > "$COMPOSE_CALLS"; : > "$RESTORE_CALLS"; : > "$BACKUP_CALLS"
sed -i 's|^DUMPBOX_SERVER_IMAGE=.*|DUMPBOX_SERVER_IMAGE=dumpbox/server:mycustom|' "$BUNDLE/.env"
run_upgrade healthy
check "custom pinned image upgrade exits zero" test "$UPGRADE_RC" -eq 0
check "custom pinned image is preserved in .env" \
  grep -q '^DUMPBOX_SERVER_IMAGE=dumpbox/server:mycustom$' "$BUNDLE/.env"
check "custom pinned image is retained as the previous image" \
  grep -q '^tag dumpbox/server:mycustom dumpbox/server:previous$' "$DOCKER_CALLS"
sed -i 's|^DUMPBOX_SERVER_IMAGE=.*|DUMPBOX_SERVER_IMAGE=dumpbox/server:1.0.0|' "$BUNDLE/.env"

# ------------------------------- case 3: rollback with a failing data restore
: > "$DOCKER_CALLS"; : > "$COMPOSE_CALLS"; : > "$RESTORE_CALLS"
RESTORE_FAIL=1 run_upgrade unhealthy
check "failing restore still exits non-zero" test "$UPGRADE_RC" -ne 0
check "image is still restored when data restore fails" \
  grep -q '^tag dumpbox/server:previous dumpbox/server:1.0.0$' "$DOCKER_CALLS"
check "failed data restore is reported" grep -q 'data restore from' "$TEST_ROOT/upgrade.err"
check "diagnostics are printed when rollback fails" \
  grep -q 'upgrade failure diagnostics' "$TEST_ROOT/upgrade.err"
check "previous image is still retained" \
  bash -c "! grep -q '^image rm' '$DOCKER_CALLS'"

echo "Upgrade rollback tests passed (offline stubs; no real image or user data)."
