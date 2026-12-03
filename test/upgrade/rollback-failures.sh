#!/usr/bin/env bash
# Rollback failure handling:
#   1) docker start fails during rollback -> visible failure, no silent success,
#      original container renamed back (stopped), no pre-smb-view leftover.
#   2) restored container starts but never becomes healthy -> bounded wait,
#      warning + nonzero exit, original container running under original name.
set -euo pipefail
IMAGE="$1"
ROOT="${DUMPBOX_REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"

run_fixture() { # $1 container $2 base $3 secret $4 port
  local C="$1" BASE="$2"
  rm -rf "$BASE" && mkdir -p "$BASE/db" "$BASE/storage" "$BASE/view" "$BASE/bin"
  chmod 700 "$BASE/db" "$BASE/storage" "$BASE/view"
  docker rm -f "$C" >/dev/null 2>&1 || true
  docker rm -f $(docker ps -aq --filter name="$C-pre-smb-view") >/dev/null 2>&1 || true
  docker run -d --name "$C" --network host --user 1000:1000 \
    -v "$ROOT/backend":/opt/dumpbox/backend:ro \
    -v "$BASE":/lab \
    -e DUMPBOX_DATA_DIR=/lab/db \
    -e DUMPBOX_STORAGE_DIR=/lab/storage \
    -e DUMPBOX_SESSION_SECRET="$3" \
    -e DUMPBOX_REGISTRATION_ENABLED=false \
    -e HOST=127.0.0.1 \
    -e PORT="$4" \
    "$IMAGE" >/dev/null
  local code=""
  for i in $(seq 1 60); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$4/api/v1/session" || true)
    [ "$code" = "200" ] && break
    sleep 1
  done
  [ "$code" = "200" ] || { echo "fixture server not ready" >&2; exit 1; }
}

# --- case 1: restored container fails to start ---
C1="dumpbox-lab-upg-rb-startfail"
B1="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-rb-startfail"
run_fixture "$C1" "$B1" 'rb-startfail-secret-20261202-00000000000000000001' 39094
cat > "$B1/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "start" ] && [ "${START_FAIL_FLAG:-0}" = "1" ]; then
  echo "shim: simulated docker start failure" >&2
  exit 125
fi
exec /usr/bin/docker "$@"
EOF
chmod +x "$B1/bin/docker"
export DUMPBOX_CONTAINER="$C1"
export DUMPBOX_BACKUP_DIR="$B1/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export DUMPBOX_HEALTH_TIMEOUT=3
export DUMPBOX_ROLLBACK_HEALTH_TIMEOUT=3
export START_FAIL_FLAG=1
export PATH="$B1/bin:$PATH"
if "$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$B1/apply.log" 2>&1; then
  echo "FAIL: upgrade unexpectedly succeeded" >&2
  exit 1
fi
grep -q 'ROLLBACK FAILED: could not start' "$B1/apply.log" || { echo "no start-failure diagnostic" >&2; exit 1; }
docker inspect -f '{{.Name}}' "$C1" | grep -q "/$C1" || { echo "original name not restored" >&2; exit 1; }
if docker ps -a --format '{{.Names}}' | grep -q "^$C1-pre-smb-view-"; then
  echo "leftover pre-smb-view container (case 1)" >&2
  exit 1
fi
docker stop "$C1" >/dev/null 2>&1 || true
docker rm "$C1" >/dev/null 2>&1 || true

# --- case 2: restored container starts but never healthy ---
C2="dumpbox-lab-upg-rb-nh"
B2="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-rb-nh"
run_fixture "$C2" "$B2" 'rb-nh-secret-20261202-00000000000000000002' 39095
cat > "$B2/bin/docker" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "inspect" ] && [[ "\$*" == *dumpbox-lab-upg-rb-nh* ]] \
   && [[ "\$*" == *'{{.State.Health.Status}}'* ]]; then
  echo unhealthy
  exit 0
fi
exec /usr/bin/docker "\$@"
EOF
chmod +x "$B2/bin/docker"
export DUMPBOX_CONTAINER="$C2"
export DUMPBOX_BACKUP_DIR="$B2/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export DUMPBOX_HEALTH_TIMEOUT=3
export DUMPBOX_ROLLBACK_HEALTH_TIMEOUT=3
export PATH="$B2/bin:$PATH"
if "$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$B2/apply.log" 2>&1; then
  echo "FAIL: upgrade unexpectedly succeeded (never-healthy case)" >&2
  exit 1
fi
grep -q 'ROLLBACK WARNING' "$B2/apply.log" || { echo "no health warning diagnostic" >&2; exit 1; }
docker inspect -f '{{.State.Running}}' "$C2" | grep -q true || { echo "original not running after restore" >&2; exit 1; }
if docker ps -a --format '{{.Names}}' | grep -q "^$C2-pre-smb-view-"; then
  echo "leftover pre-smb-view container (case 2)" >&2
  exit 1
fi
docker stop "$C2" >/dev/null 2>&1 || true
docker rm "$C2" >/dev/null 2>&1 || true

# --- case 3: docker rename fails during rollback ---
C3="dumpbox-lab-upg-rb-renfail"
B3="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-rb-renfail"
run_fixture "$C3" "$B3" 'rb-renfail-secret-20261202-00000000000000000003' 39097
RNCOUNT="$B3/rename-count"
echo 0 > "$RNCOUNT"
cat > "$B3/bin/docker" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "inspect" ] && [[ "\$*" == *dumpbox-lab-upg-rb-renfail* ]] \
   && [[ "\$*" == *'{{.State.Health.Status}}'* ]]; then
  echo unhealthy
  exit 0
fi
if [ "\${1:-}" = "rename" ]; then
  n=\$(cat "$RNCOUNT")
  n=\$((n + 1))
  echo "\$n" > "$RNCOUNT"
  if [ "\$n" -gt 1 ]; then
    echo "shim: simulated docker rename failure during rollback" >&2
    exit 125
  fi
  /usr/bin/docker rename "\$2" "\$3"
  exit 0
fi
exec /usr/bin/docker "\$@"
EOF
chmod +x "$B3/bin/docker"
export DUMPBOX_CONTAINER="$C3"
export DUMPBOX_BACKUP_DIR="$B3/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view
export DUMPBOX_HEALTH_TIMEOUT=3
export DUMPBOX_ROLLBACK_HEALTH_TIMEOUT=3
export PATH="$B3/bin:$PATH"
if "$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$B3/apply.log" 2>&1; then
  echo "FAIL: upgrade unexpectedly succeeded (rename-failure case)" >&2
  exit 1
fi
grep -q 'ROLLBACK FAILED: could not rename' "$B3/apply.log" || { echo "no rename-failure diagnostic" >&2; exit 1; }
grep -q 'dumpbox-lab-upg-rb-renfail' "$B3/apply.log" || { echo "no docker ps -a state shown" >&2; exit 1; }
# The pre-smb-view container is preserved (rename failed) — never silently lost.
docker inspect -f '{{.State.Running}}' "$C3" | grep -q true && { echo "FAIL: original running despite rename failure" >&2; exit 1; }
[ "$(docker ps -aq --filter name="^$C3$")" ] && docker rm -f "$C3" >/dev/null 2>&1 || true
docker rm -f $(docker ps -aq --filter name="$C3-pre-smb-view") >/dev/null 2>&1 || true

echo "rollback-failures test passed"
