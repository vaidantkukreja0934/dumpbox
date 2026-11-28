#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT=""
SERVER_PID=""
# Test-only: unlock 0500-locked user subtrees before recursive fixture cleanup.
export NODE_OPTIONS="--require $ROOT/scripts/test-cleanup-preload.js"

# When the root filesystem is nearly full, the backup-restore flow's 512 MiB
# staging reserve cannot be satisfied there. If another filesystem is mounted,
# point the reserve-hungry test tmp base at it.
if [[ -z "${DUMPBOX_TEST_TMP_BASE:-}" ]]; then
  avail_kb="$(df -Pk / | awk 'NR==2 {print $4}')"
  if (( avail_kb < 1536000 )); then
    for mount in /media/external-usb /mnt/external; do
      if [[ -d "$mount" && -w "$mount" ]]; then
        export DUMPBOX_TEST_TMP_BASE="$mount/opencode-suite-tmp"
        mkdir -p "$DUMPBOX_TEST_TMP_BASE"
        break
      fi
    done
  fi
fi

server_process_alive() {
  local state
  state="$(ps -o stat= -p "$SERVER_PID" 2>/dev/null | awk '{print $1}')"
  [[ -n "$state" && "$state" != Z* ]]
}

cleanup() {
  if [[ -n "${SERVER_PID:-}" ]]; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    for _ in {1..50}; do
      if ! server_process_alive; then break; fi
      sleep 0.1
    done
    if server_process_alive; then
      kill -KILL "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [[ -n "${TEST_ROOT:-}" && -d "$TEST_ROOT" ]]; then
    if [[ "$(dirname "$TEST_ROOT")" == "/tmp" && "$(basename "$TEST_ROOT")" == dumpbox-test-* ]]; then
      # SMB root guard locks user subtree parents to 0500; unlock for removal.
      find "$TEST_ROOT" -type d -regex '.*/u[0-9]+' -exec chmod 700 {} + 2>/dev/null || true
      rm -rf -- "$TEST_ROOT"
    else
      echo "SAFETY STOP: Refusing to remove unexpected path: $TEST_ROOT" >&2
    fi
  fi
}
trap cleanup EXIT INT TERM

cd "$ROOT"

# Plain HTTP fixtures must not inherit deployment-only cookie/proxy settings.
unset DUMPBOX_TRUST_PROXY DUMPBOX_COOKIE_SECURE
export DUMPBOX_TEST_FIXTURE=1
# Admin maintenance routes in test apps must never target the host service.
export DUMPBOX_SYSTEMD_UNIT="dumpbox-isolated-test.service"
export DUMPBOX_SYSTEMD_SCOPE="user"

echo "Running disposable SQLite migration tests..."
node "$ROOT/scripts/test-migrations.js"
node "$ROOT/scripts/test-migration-concurrency.js"
node "$ROOT/scripts/test-auth-throttle.js"
node "$ROOT/scripts/test-trusted-proxy.js"
node "$ROOT/scripts/test-folder-migration.js"
node "$ROOT/scripts/test-internal-namespace.js"
node "$ROOT/scripts/test-virtual-roots.js"
node "$ROOT/scripts/test-host-adapter.js"
node "$ROOT/scripts/test-quota-reservations.js"
node "$ROOT/scripts/test-quota-upload-storage.js"
node "$ROOT/scripts/test-job-queue.js"
node "$ROOT/scripts/test-request-limiter.js"
node "$ROOT/scripts/test-note-share-password.js"
node "$ROOT/scripts/test-login-flow.js"
node "$ROOT/scripts/test-security-policy.js"
node "$ROOT/scripts/test-kernel-integration-interfaces.js"
node "$ROOT/scripts/test-smb-provision.js"
node "$ROOT/scripts/test-project-quota-host.js"
node "$ROOT/scripts/test-fanotify-listener.js"
node "$ROOT/scripts/test-backup-verify.js"
node "$ROOT/scripts/test-native-auth.js"
node "$ROOT/scripts/test-appearance-sync.js"
bash "$ROOT/scripts/test-release-archive.sh"
node "$ROOT/scripts/test-openapi-v1.js"
node "$ROOT/scripts/test-licensing-substitutions.js"

if ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq '(^|[.:])3072$'; then
  echo "ERROR: Port 3072 is already occupied. No server was started."
  exit 1
fi

TEST_ROOT="$(mktemp -d /tmp/dumpbox-test-XXXXXX)"
mkdir -p "$TEST_ROOT/data" "$TEST_ROOT/storage"

case "$TEST_ROOT" in
  /tmp/dumpbox-test-*) ;;
  *) echo "SAFETY STOP: Invalid test directory."; exit 1 ;;
esac

export DUMPBOX_DATA_DIR="$TEST_ROOT/data"
export DUMPBOX_STORAGE_DIR="$TEST_ROOT/storage"
export DUMPBOX_SESSION_SECRET="isolated-test-session-secret-change-after-run"
export PORT=3072
export HOST=127.0.0.1
mkdir -p "$TEST_ROOT/local-import"
export DUMPBOX_LOCAL_ROOTS="Test=$TEST_ROOT/local-import"
export DUMPBOX_TEST_LOCAL_DIR="$TEST_ROOT/local-import"

echo "Starting isolated DumpBox test backend..."
node "$ROOT/backend/server.js" > "$TEST_ROOT/server.log" 2>&1 &
SERVER_PID=$!

READY=0
for _ in {1..50}; do
  if curl -fsS --max-time 1 http://127.0.0.1:3072/api/session >/dev/null 2>&1; then
    READY=1
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "ERROR: Test backend exited during startup:"
    cat "$TEST_ROOT/server.log"
    exit 1
  fi
  sleep 0.2
done

if [[ "$READY" != "1" ]]; then
  echo "ERROR: Isolated backend did not become ready. Server log:"
  cat "$TEST_ROOT/server.log"
  exit 1
fi

if ! cmp -s <(curl -fsS --max-time 5 http://127.0.0.1:3072/) \
  <(curl -fsS --max-time 5 http://127.0.0.1:3072/admin); then
  echo "ERROR: /admin does not serve the unified main application shell."
  exit 1
fi
echo "Unified admin route test passed: /admin serves the main application shell."

echo "Creating test-only account..."
curl -fsS --max-time 10 \
  -X POST http://127.0.0.1:3072/api/setup \
  -H 'Content-Type: application/json' \
  --data '{"username":"tester","password":"pw-tester-123"}'
echo
node "$ROOT/scripts/test-isolated-host-boundary.js"
node "$ROOT/scripts/test-smb-config.js"
node "$ROOT/scripts/test-smb-rule-equiv.js"
node "$ROOT/scripts/test-reconciler.js"
node "$ROOT/scripts/test-root-entry-relocation.js"
node "$ROOT/scripts/test-storage-layout.js"
node "$ROOT/scripts/test-smb-storage-contract.js"
node "$ROOT/scripts/test-smb-website-sync.js"
node "$ROOT/scripts/test-webdav.js"
node "$ROOT/scripts/test-webdav-locks.js"
node "$ROOT/scripts/test-smb-admin.js"
node "$ROOT/scripts/test-admin-rate-limit.js"
node "$ROOT/scripts/test-disk-full.js"
node "$ROOT/scripts/test-preflight-upgrade.js"
node "$ROOT/scripts/test-smb-service-control.js"
bash "$ROOT/scripts/test-smb-helper.sh"
node "$ROOT/scripts/test-prod-deploy-safety.js"
node "$ROOT/scripts/test-smb-install.js"
node "$ROOT/scripts/test-smb-enable.js"
node "$ROOT/scripts/test-smb-account.js"
node "$ROOT/scripts/test-smb-interfaces.js"
node "$ROOT/scripts/test-tailscale-redirect.js"
node "$ROOT/scripts/test-smb-source-repair.js"
bash "$ROOT/scripts/test-smb-real-sandbox.sh"
bash "$ROOT/scripts/test-smb-recycle-cycle.sh"
node "$ROOT/scripts/test-migration-admin-api.js"
node "$ROOT/scripts/test-app-integration.js"
node "$ROOT/scripts/test-v1-adapter-parity.js"
node "$ROOT/scripts/test-permission-acl.js"
node "$ROOT/scripts/test-admin-password-reset.js"
node "$ROOT/scripts/test-project-quota.js"
node "$ROOT/scripts/test-audit-actor.js"
node "$ROOT/scripts/test-trash-ownership.js"
node "$ROOT/scripts/test-storage-integrity.js"
node "$ROOT/scripts/test-data-migration.js"
node "$ROOT/scripts/test-cross-protocol-ownership.js"
node "$ROOT/scripts/test-transfer-reliability.js"
node "$ROOT/scripts/test-backup-restore-drill.js"
node "$ROOT/scripts/test-pending-restore.js"
node "$ROOT/scripts/test-v1-route-coverage.js"

echo "Running frontend tests against the isolated backend..."
if ! npm --prefix "$ROOT/frontend" run test:unit -- "$@"; then
  echo "Isolated backend log (for failed test diagnosis):"
  cat "$TEST_ROOT/server.log"
  exit 1
fi

node "$ROOT/scripts/test-frontend-dist-drift.js"
