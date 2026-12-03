#!/usr/bin/env bash
# TERM just after the old container has been stopped but BEFORE it is renamed
# must restore the original container under its original name, running and
# healthy, with no leftover pre-smb-view container.
set -euo pipefail
IMAGE="$1"
ROOT="${DUMPBOX_REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
C="dumpbox-lab-upg-pre-rename"
BASE="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-pre-rename"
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
  -e DUMPBOX_SESSION_SECRET=prerename-secret-20261202-00000000000000000000 \
  -e DUMPBOX_REGISTRATION_ENABLED=false \
  -e HOST=127.0.0.1 \
  -e PORT=39094 \
  "$IMAGE" >/dev/null

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:39094/api/v1/session" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "$code" = "200" ] || { echo "fixture server not ready" >&2; exit 1; }

MARK="$BASE/stage"
: > "$MARK"
cat > "$BIN/docker" <<EOF
#!/usr/bin/env bash
# Block at the rename step (after old stopped, before old->new rename), so the
# TERM deterministically exercises the "before rename" restore branch.
if [ "\${1:-}" = "rename" ]; then
  echo rename-reached >> "$MARK"
  sleep 12
fi
exec /usr/bin/docker "\$@"
EOF
chmod +x "$BIN/docker"

export DUMPBOX_CONTAINER="$C"
export DUMPBOX_BACKUP_DIR="$BASE/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export PATH="$BIN:$PATH"

"$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$BASE/apply.log" 2>&1 &
PID=$!

# Wait for the rename attempt to be intercepted, then interrupt before it is
# allowed to proceed.
for i in $(seq 1 600); do
  grep -q '^rename-reached$' "$MARK" 2>/dev/null && break
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.2
done
grep -q '^rename-reached$' "$MARK" || { echo "rename stage never reached" >&2; exit 1; }
kill -TERM "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true

wait_restored() { # poll up to ~30s for the original name to be running
  for _ in $(seq 1 60); do
    docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null | grep -q "^true$" && return 0
    sleep 0.5
  done
  return 1
}
wait_restored || { echo "original not restored running" >&2; exit 1; }
docker inspect -f '{{.State.Health.Status}}' "$C" | grep -q healthy || { echo "original not healthy" >&2; exit 1; }
if docker ps -a --format '{{.Names}}' | grep -q "^$C-pre-smb-view-"; then
  echo "leftover pre-smb-view container" >&2
  exit 1
fi
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | grep -q 'DUMPBOX_SMB_VIRTUAL_NAMES=1' && { echo "view env on restored" >&2; exit 1; }
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | grep -Fq 'DUMPBOX_SESSION_SECRET=prerename-secret-20261202-00000000000000000000' || { echo "env lost" >&2; exit 1; }

docker stop "$C" >/dev/null
docker rm "$C" >/dev/null
echo "trap-before-rename test passed"
