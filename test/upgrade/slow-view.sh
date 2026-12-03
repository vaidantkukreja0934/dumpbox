#!/usr/bin/env bash
# The view-ready wait budget must support projections that take longer than
# 15s. Simulate the server not logging "SMB view] watching" until the 20th
# polling attempt; the upgrade must succeed and keep the new container.
set -euo pipefail
IMAGE="$1"
ROOT="${DUMPBOX_REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
C="dumpbox-lab-upg-slowview"
BASE="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-slowview"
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
  -e DUMPBOX_SESSION_SECRET=slowview-secret-20261202-00000000000000000000 \
  -e DUMPBOX_REGISTRATION_ENABLED=false \
  -e HOST=127.0.0.1 \
  -e PORT=39096 \
  "$IMAGE" >/dev/null

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:39096/api/v1/session" || true)
  [ "$code" = "200" ] && break
  sleep 1
done
[ "$code" = "200" ] || { echo "fixture server not ready" >&2; exit 1; }

COUNTER="$BASE/log-count"
echo 0 > "$COUNTER"
cat > "$BIN/docker" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "logs" ]; then
  n=\$(cat "$COUNTER")
  n=\$((n + 1))
  echo "\$n" > "$COUNTER"
  if [ "\$n" -ge 20 ]; then
    echo "[DumpBox SMB view] watching slowview"
  fi
  exit 0
fi
exec /usr/bin/docker "\$@"
EOF
chmod +x "$BIN/docker"

export DUMPBOX_CONTAINER="$C"
export DUMPBOX_BACKUP_DIR="$BASE/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export PATH="$BIN:$PATH"

"$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$BASE/apply.log" 2>&1
grep -q 'upgrade applied, healthy' "$BASE/apply.log" || { echo "upgrade not reported success" >&2; exit 1; }
docker inspect -f '{{.State.Health.Status}}' "$C" | grep -q healthy || { echo "new container not healthy" >&2; exit 1; }
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" | grep -Fq 'DUMPBOX_SMB_VIRTUAL_NAMES=1' || { echo "view env missing" >&2; exit 1; }
OLDN="$(docker ps -aq --filter name="$C-pre-smb-view-" | head -1)"
[ -n "$OLDN" ] || { echo "preserved pre-smb-view container missing" >&2; exit 1; }
docker inspect -f '{{.State.Running}}' "$OLDN" | grep -q false || { echo "preserved old container is running" >&2; exit 1; }

docker stop "$C" >/dev/null
docker rm "$C" >/dev/null
docker rm -f "$OLDN" >/dev/null 2>&1 || true
echo "slow-view test passed"
