#!/usr/bin/env bash
# Offline regression test for F7: uninstall must enable every optional Compose
# profile so profile-only containers (public-drop, receiver) are not left behind.
# docker is stubbed; no daemon, image or user data is touched.
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-uninstall-test.XXXXXX")
trap 'rm -rf -- "$TEST_ROOT"' EXIT
BIN="$TEST_ROOT/bin"
BUNDLE="$TEST_ROOT/bundle"
mkdir -p "$BIN" "$BUNDLE"

check() {
  local desc=$1; shift
  if "$@"; then echo "ok - $desc"; else echo "FAIL - $desc" >&2; exit 1; fi
}

cp "$ROOT/deploy/server/uninstall.sh" "$BUNDLE/uninstall.sh"
cat > "$BUNDLE/.env" <<EOF
COMPOSE_PROJECT_NAME=dumpbox-server
DUMPBOX_SERVER_IMAGE=dumpbox/server:1.0.0
DUMPBOX_DATA_DIR=$TEST_ROOT/data
DUMPBOX_STORAGE_DIR=$TEST_ROOT/storage
DUMPBOX_SESSION_SECRET=synthetic-uninstall-secret-value
EOF
# A real data file that must survive uninstall.
mkdir -p "$TEST_ROOT/data"
echo "keepme" > "$TEST_ROOT/data/dumpbox.db"

export DOCKER_CALLS="$TEST_ROOT/docker.calls"
: > "$DOCKER_CALLS"
cat > "$BIN/docker" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_CALLS"
exit 0
STUB
chmod +x "$BIN/docker"
export PATH="$BIN:$PATH"

sh "$BUNDLE/uninstall.sh" > "$TEST_ROOT/out" 2>&1
rc=$?
check "uninstall exits zero" test "$rc" -eq 0
check "down enables the public profile" grep -q -- '--profile public' "$DOCKER_CALLS"
check "down enables the receiver profile" grep -q -- '--profile receiver' "$DOCKER_CALLS"
check "down removes orphaned profile containers" grep -q -- 'down --remove-orphans' "$DOCKER_CALLS"
check "config is kept by default" test -f "$BUNDLE/.env"
check "user data is not deleted" test -f "$TEST_ROOT/data/dumpbox.db"

# C-11: --delete-config must really delete the secret-bearing config.
cp "$ROOT/deploy/server/uninstall.sh" "$BUNDLE/uninstall-delete.sh"
sh "$BUNDLE/uninstall-delete.sh" --delete-config > "$TEST_ROOT/out-delete" 2>&1
check "--delete-config removes .env" test ! -e "$BUNDLE/.env"
check "--delete-config leaves no secret-bearing copy" \
  bash -c "! find '$BUNDLE' -maxdepth 1 -name '.env*' -print -quit | grep -q ."
check "user data survives --delete-config" test -f "$TEST_ROOT/data/dumpbox.db"

echo "Uninstall profile tests passed (offline stub; no real container or user data)."
