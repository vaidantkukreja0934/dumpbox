#!/usr/bin/env bash
# Upgrade script must restore the original container if the new container fails
# to start. We simulate the failure with a docker shim that fails `docker run`
# once, then delegates everything else to the real docker.
set -euo pipefail
IMAGE="$1"
ROOT="${DUMPBOX_REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
C="dumpbox-lab-upg-rollback"
BASE="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-rollback"
rm -rf "$BASE" && mkdir -p "$BASE/db" "$BASE/storage" "$BASE/view"
chmod 700 "$BASE/db" "$BASE/storage" "$BASE/view"
docker rm -f "$C" >/dev/null 2>&1 || true

docker run -d --name "$C" --network host --user 1000:1000 \
  -v "$ROOT/backend":/opt/dumpbox/backend:ro \
  -v "$BASE":/lab \
  -e DUMPBOX_DATA_DIR=/lab/db \
  -e DUMPBOX_STORAGE_DIR=/lab/storage \
  -e DUMPBOX_REGISTRATION_ENABLED=false \
  -e HOST=127.0.0.1 \
  -e PORT=39091 \
  "$IMAGE" >/dev/null

REAL_DOCKER="$(command -v docker)"
FAKEBIN="$BASE/fakebin"
mkdir -p "$FAKEBIN"
cat > "$FAKEBIN/docker" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "run" ] && [ -z "${FAIL_FLAG:-}" ]; then
  echo "shim: simulated docker run failure" >&2
  exit 125
fi
exec /usr/bin/docker "$@"
EOF
chmod +x "$FAKEBIN/docker"

export DUMPBOX_CONTAINER="$C"
export DUMPBOX_BACKUP_DIR="$BASE/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export PATH="$FAKEBIN:$PATH"

if "$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$BASE/apply.log" 2>&1; then
  echo "FAIL: upgrade unexpectedly succeeded" >&2
  exit 1
fi

# The old container must be back under its original name and running.
docker inspect -f '{{.Name}} {{.State.Running}}' "$C" | grep -q "/$C true" || {
  echo "FAIL: original container not restored" >&2
  docker ps -a --format '{{.Names}} {{.Status}}' | grep dumpbox-lab-upg-rollback || true
  exit 1
}
docker inspect -f '{{.Config.Env}}' "$C" | grep -qv DUMPBOX_SMB_VIRTUAL_NAMES || {
  echo "FAIL: restored container must not carry view env" >&2
  exit 1
}

docker stop "$C" >/dev/null
docker rm "$C" >/dev/null
echo "rollback-shim test passed"
