#!/usr/bin/env bash
# Interrupted-upgrade recovery: TERM mid-upgrade (before the new container is
# healthy) must restore the previous container under its original name,
# running, with no view env and no leftover "pre-smb-view" container.
set -euo pipefail
IMAGE="$1"
ROOT="${DUMPBOX_REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
C="dumpbox-lab-upg-int"
BASE="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-int"
BIN="$BASE/bin"
rm -rf "$BASE" && mkdir -p "$BASE/db" "$BASE/storage" "$BASE/view" "$BIN"
chmod 700 "$BASE/db" "$BASE/storage" "$BASE/view"
docker rm -f "$C" >/dev/null 2>&1 || true
docker rm -f $(docker ps -aq --filter name="$C-pre-smb-view") >/dev/null 2>&1 || true

docker run -d --name "$C" --network host --user 1000:1000 \
  -v "$ROOT/backend":/opt/dumpbox/backend:ro \
  -v "$BASE":/lab \
  -e DUMPBOX_DATA_DIR=/lab/db \
  -e DUMPBOX_STORAGE_DIR=/lab/storage \
  -e DUMPBOX_SESSION_SECRET=interrupt-secret-20261202-00000000000000000000 \
  -e DUMPBOX_REGISTRATION_ENABLED=false \
  -e HOST=127.0.0.1 \
  -e PORT=39091 \
  "$IMAGE" >/dev/null

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:39091/api/v1/session" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "$code" = "200" ] || { echo "interrupt fixture server not ready" >&2; exit 1; }

# Fake docker: the new container's health is forever "unhealthy", so the
# upgrade script stays in its health loop until we interrupt it. Everything
# else falls through to the real docker binary.
cat > "$BIN/docker" <<'EOF'
#!/usr/bin/env bash
# Lie only about the health of the NEW container (name == fixture container,
# before it is renamed). Every other call falls through to real docker.
if [ "${1:-}" = "inspect" ] && [[ "$*" == *'{{.State.Health.Status}}'* ]] \
   && [[ "$*" == *dumpbox-lab-upg-int* ]]; then
  echo unhealthy
  exit 0
fi
exec /usr/bin/docker "$@"
EOF
chmod +x "$BIN/docker"

export DUMPBOX_CONTAINER="$C"
export DUMPBOX_BACKUP_DIR="$BASE/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export PATH="$BIN:$PATH"

"$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$BASE/apply.log" 2>&1 &
PID=$!

# Wait until the old container has been renamed (i.e. the script passed the
# stop/rename stage and is inside its health loop), then interrupt it.
RENAMED=0
for i in $(seq 1 120); do
  if docker ps -a --format '{{.Names}}' | grep -q "^$C-pre-smb-view-"; then
    RENAMED=1
    break
  fi
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.5
done
[ "$RENAMED" = "1" ] || { echo "upgrade never reached rename stage" >&2; exit 1; }

kill -TERM "$PID"
wait "$PID" 2>/dev/null || true

# Recovery assertions.
docker inspect -f '{{.State.Running}}' "$C" | grep -q true || { echo "old container not restored running" >&2; exit 1; }
docker inspect -f '{{.State.Health.Status}}' "$C" | grep -q healthy || { echo "restored container not healthy" >&2; exit 1; }
if docker ps -a --format '{{.Names}}' | grep -q "^$C-pre-smb-view-"; then
  echo "leftover pre-smb-view container remains" >&2
  exit 1
fi
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | grep -q 'DUMPBOX_SMB_VIRTUAL_NAMES=1' && { echo "view env left on restored container" >&2; exit 1; }
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | grep -q 'DUMPBOX_SMB_VIEW_ROOT' && { echo "view root env left on restored container" >&2; exit 1; }
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | grep -Fq 'DUMPBOX_SESSION_SECRET=interrupt-secret-20261202-00000000000000000000' || { echo "env not preserved" >&2; exit 1; }

docker stop "$C" >/dev/null
docker rm "$C" >/dev/null
echo "interrupted-upgrade test passed"
