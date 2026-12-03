#!/usr/bin/env bash
# DumpBox SMB virtual-name view — regression suite.
# Requires: docker, jq, sqlite3, smbclient (host), node (host, for this script
# only — tests run inside the dumpbox/server image which provides
# better-sqlite3).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
export DUMPBOX_REPO_ROOT="$ROOT"
IMAGE="${DUMPBOX_IMAGE:-dumpbox/server:1.1.1}"
BASE="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}"
HTTP_PORT="${SMBVIEW_HTTP_PORT:-39070}"
INT_PORT="${SMBVIEW_INT_PORT:-39080}"
BUILD="$BASE/build"
FIXTURE="$BASE/fixture.tar.gz"
CONTAINER_MAIN="dumpbox-lab-tests"
CONTAINER_INT="dumpbox-lab-int"

cleanup_lab() {
  if [ -z "${KEEP_LAB_SNAPSHOT:-}" ]; then
    docker rm -f "$CONTAINER_MAIN" "$CONTAINER_INT" >/dev/null 2>&1 || true
  fi
}
trap cleanup_lab EXIT

rm -rf "$BASE" && mkdir -p "$BUILD/db" "$BUILD/storage" "$BUILD/view"
chmod 700 "$BUILD/db" "$BUILD/storage" "$BUILD/view"

echo "== [1/5] building fixture =="
docker rm -f "$CONTAINER_MAIN" >/dev/null 2>&1 || true
docker run -d --name "$CONTAINER_MAIN" --network host --user 1000:1000 \
  -v "$ROOT/backend":/opt/dumpbox/backend:ro \
  -v "$BUILD":/lab \
  -e DUMPBOX_DATA_DIR=/lab/db \
  -e DUMPBOX_STORAGE_DIR=/lab/storage \
  -e DUMPBOX_SESSION_SECRET=lab-session-secret-20261202-0000000000001 \
  -e DUMPBOX_REGISTRATION_ENABLED=true \
  -e DUMPBOX_SMB_VIRTUAL_NAMES=1 \
  -e DUMPBOX_SMB_VIEW_ROOT=/lab/view \
  -e DUMPBOX_RECONCILE_DISABLED=1 \
  -e DUMPBOX_COOKIE_SECURE=0 \
  -e HOST=127.0.0.1 \
  -e PORT="$HTTP_PORT" \
  "$IMAGE" >/dev/null

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$HTTP_PORT/api/v1/session" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "$code" = "200" ] || { echo "server did not become ready" >&2; exit 1; }

JAR="$BUILD/cookies.txt"
register() { # $1 user $2 pass
  curl -s -X POST "http://127.0.0.1:$HTTP_PORT/api/v1/auth/register" \
    -H 'Content-Type: application/json' \
    -d "{\"username\":\"$1\",\"password\":\"$2\"}" >/dev/null
}
login() { # $1 user $2 pass $3 jar
  curl -s -c "$3" -X POST "http://127.0.0.1:$HTTP_PORT/api/login" \
    -H 'Content-Type: application/json' \
    -H "Origin: http://127.0.0.1:$HTTP_PORT" \
    -d "{\"username\":\"$1\",\"password\":\"$2\"}" >/dev/null
}
upload_as() { # $1 jar $2 folder $3 file
  curl -s -b "$1" -X POST "http://127.0.0.1:$HTTP_PORT/api/upload" \
    -H "Origin: http://127.0.0.1:$HTTP_PORT" \
    -F "folder=$2" -F "files=@$3" >/dev/null
}

register vaidantkukreja 'LabOnly!2026'
login  vaidantkukreja 'LabOnly!2026' "$JAR"
printf 'probe payload\n' > "$BUILD/probe.txt"
printf 'notes payload\n' > "$BUILD/notes.pdf"
printf 'wallpaper payload\n' > "$BUILD/wall.jpg"
printf 'dump payload\n' > "$BUILD/dump-note.txt"
upload_as "$JAR" 'Pdfs/Bio Pdfs' "$BUILD/probe.txt"
upload_as "$JAR" 'Pdfs' "$BUILD/notes.pdf"
upload_as "$JAR" 'Wallpapers' "$BUILD/wall.jpg"
upload_as "$JAR" 'DUMP' "$BUILD/dump-note.txt"

register seconduser 'SecondOnly!2026'
login seconduser 'SecondOnly!2026' "$BUILD/cookies2.txt"
printf 'second-user payload\n' > "$BUILD/b-file.txt"
upload_as "$BUILD/cookies2.txt" 'Docs' "$BUILD/b-file.txt"

# Wait for watcher + first sync so the view is fully materialised.
sleep 5
find "$BUILD/view" -type f | grep -q 'u1/FILES/Pdfs/Bio Pdfs/probe.txt' || { echo "fixture view link missing" >&2; exit 1; }
docker stop "$CONTAINER_MAIN" >/dev/null
sqlite3 "$BUILD/db/dumpbox.db" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null
tar czf "$FIXTURE" -C "$BUILD" db storage view
echo "fixture ready: $FIXTURE"

echo "== [2/5] unit tests =="
mkdir -p "$BASE/unit"
for t in "$ROOT"/test/unit/*.test.mjs; do
  name=$(basename "$t")
  cp -a "$BUILD" "$BASE/unit/$name.dir"
  # --entrypoint node is REQUIRED: the image's entrypoint always starts the
  # server and would silently ignore the test command.
  docker run --rm --entrypoint node --user 1000:1000 \
    -v "$ROOT/backend":/opt/dumpbox/backend:ro \
    -v "$ROOT/test/unit":/opt/dumpbox/test/unit:ro \
    -v "$BASE/unit/$name.dir":/lab:rw \
    -e SMBVIEW_FIXTURE_DIR=/lab \
    -e DUMPBOX_DATA_DIR=/lab/db \
    -e DUMPBOX_STORAGE_DIR=/lab/storage \
    -w /opt/dumpbox \
    --network host \
    "$IMAGE" --test "/opt/dumpbox/test/unit/$name" || { echo "UNIT FAILED: $name" >&2; exit 1; }
done
echo "unit tests passed"

echo "== [3/5] API integration tests =="
INT="$BASE/integration"
cp -a "$BUILD" "$INT"
docker rm -f "$CONTAINER_INT" >/dev/null 2>&1 || true
docker run -d --name "$CONTAINER_INT" --network host --user 1000:1000 \
  -v "$ROOT/backend":/opt/dumpbox/backend:ro \
  -v "$INT":/lab \
  -e DUMPBOX_DATA_DIR=/lab/db \
  -e DUMPBOX_STORAGE_DIR=/lab/storage \
  -e DUMPBOX_SESSION_SECRET=lab-session-secret-20261202-0000000000002 \
  -e DUMPBOX_REGISTRATION_ENABLED=true \
  -e DUMPBOX_SMB_VIRTUAL_NAMES=1 \
  -e DUMPBOX_SMB_VIEW_ROOT=/lab/view \
  -e DUMPBOX_RECONCILE_DISABLED=1 \
  -e DUMPBOX_COOKIE_SECURE=0 \
  -e HOST=127.0.0.1 \
  -e PORT="$INT_PORT" \
  "$IMAGE" >/dev/null
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$INT_PORT/api/v1/session" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "$code" = "200" ] || { echo "integration server did not become ready" >&2; exit 1; }
for integration_test in api-flows.test.mjs webdav-flows.test.mjs preview-flows.test.mjs; do
  docker run --rm --entrypoint node --user 1000:1000 \
    -v "$ROOT/backend":/opt/dumpbox/backend:ro \
    -v "$ROOT/test/integration":/opt/dumpbox/test/integration:ro \
    -v "$INT":/lab:rw \
    -e SMBVIEW_INT_PORT="$INT_PORT" \
    -e SMBVIEW_LAB_DIR=/lab \
    -e DUMPBOX_DATA_DIR=/lab/db \
    -e DUMPBOX_STORAGE_DIR=/lab/storage \
    -w /opt/dumpbox \
    --network host \
    "$IMAGE" --test "/opt/dumpbox/test/integration/$integration_test" || { echo "INTEGRATION FAILED: $integration_test" >&2; exit 1; }
done
echo "API tests passed"

echo "== [4/5] real SMB system test =="
timeout 300 "$ROOT/test/smb-system.sh" "$INT" "$BASE" "$INT_PORT" || { echo "SMB SYSTEM TEST FAILED" >&2; exit 1; }

echo "== [5/5] upgrade-script tests =="
timeout 300 "$ROOT/test/upgrade/env-spaces.sh" "$IMAGE"
timeout 300 "$ROOT/test/upgrade/rollback-shim.sh" "$IMAGE"
timeout 240 "$ROOT/test/upgrade/interrupt.sh" "$IMAGE"
timeout 300 "$ROOT/test/upgrade/trap-before-rename.sh" "$IMAGE"
timeout 300 "$ROOT/test/upgrade/trap-after-rename.sh" "$IMAGE"
timeout 300 "$ROOT/test/upgrade/rollback-failures.sh" "$IMAGE"
timeout 300 "$ROOT/test/upgrade/slow-view.sh" "$IMAGE"

if [ "${USE_BROWSER_REGRESSION:-0}" = "1" ]; then
  # NODE_PATH does not feed ESM imports inside the test, but it does drive the
  # probe below; also forward the lab dir for the test's own dynamic import.
  PW_NODE_PATH="${NODE_PATH:-}"
  if [ -n "${PW_PLAYWRIGHT_LAB_DIR:-}" ]; then
    PW_NODE_PATH="${PW_NODE_PATH:+$PW_NODE_PATH:}${PW_PLAYWRIGHT_LAB_DIR}"
  fi
  if ! NODE_PATH="$PW_NODE_PATH" node -e "require.resolve('playwright-core')" >/dev/null 2>&1; then
    echo "SKIP: playwright-core not installed"
  else
    echo "== [B/6] real-browser PDF regression =="
    # (re)authenticate against the integration server and seed a real,
    # parseable PDF with a fresh session cookie.
    curl -s -c "$INT/cookies.txt" -X POST "http://127.0.0.1:$INT_PORT/api/login" \
      -H 'Content-Type: application/json' \
      -d '{"username":"vaidantkukreja","password":"LabOnly!2026"}' >/dev/null
    seed=$(curl -s -b "$INT/cookies.txt" -X POST "http://127.0.0.1:$INT_PORT/api/upload" \
      -H "Origin: http://127.0.0.1:$INT_PORT" \
      -F 'folder=All Files' \
      -F "files=@$ROOT/test/fixtures/dummy-valid.pdf;type=application/pdf")
    case "$seed" in
      *'"ok":true'*) ;;
      *) echo "BROWSER REGRESSION seed upload failed: $seed" >&2; exit 1; ;;
    esac
    SMBVIEW_BROWSER_BASE="http://127.0.0.1:$INT_PORT" \
    SMBVIEW_BROWSER_USER=vaidantkukreja \
    SMBVIEW_BROWSER_PASS='LabOnly!2026' \
    SMBVIEW_BROWSER_PDF=dummy-valid.pdf \
      NODE_PATH="$PW_NODE_PATH" \
      node "$ROOT/test/browser/pdf-blank-regression.mjs" \
      || { echo "BROWSER REGRESSION FAILED" >&2; exit 1; }
  fi
else
  echo "== browser regression skipped (set USE_BROWSER_REGRESSION=1 to enable) =="
fi

docker rm -f "$CONTAINER_MAIN" "$CONTAINER_INT" >/dev/null 2>&1 || true
echo "ALL TESTS PASSED"
