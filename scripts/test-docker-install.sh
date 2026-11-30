#!/usr/bin/env bash
# Offline tests for the guided Docker install path: bounded npm installs,
# build-network wiring, and safe recovery from an interrupted installation.
# No Docker daemon, network access or VM is involved; external commands are stubbed.
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-docker-install-test.XXXXXX")
trap 'rm -rf -- "$TEST_ROOT"' EXIT
BIN="$TEST_ROOT/bin"
mkdir -p "$BIN"

pass() { echo "ok - $*"; }
check() {
  local desc=$1
  shift
  if "$@"; then pass "$desc"; else echo "FAIL - $desc" >&2; exit 1; fi
}

DOCKER_BIN=$(command -v docker || true)
if [ -n "$DOCKER_BIN" ] && "$DOCKER_BIN" compose version >/dev/null 2>&1; then
  : > "$TEST_ROOT/compose.env"
  cat > "$TEST_ROOT/compose.env" <<EOF
COMPOSE_PROJECT_NAME=dumpbox-server
DUMPBOX_SERVER_IMAGE=dumpbox/server:1.0.0
DUMPBOX_DATA_DIR=$TEST_ROOT/data
DUMPBOX_STORAGE_DIR=$TEST_ROOT/storage
DUMPBOX_UID=$(id -u)
DUMPBOX_GID=$(id -g)
DUMPBOX_SESSION_SECRET=test-secret
DUMPBOX_BUILD_NETWORK=host
EOF
  "$DOCKER_BIN" compose --env-file "$TEST_ROOT/compose.env" \
    -f "$ROOT/deploy/server/docker-compose.yml" config -q
  check "server compose configuration is valid" true
else
  echo "skip - docker compose is unavailable; static wiring checks still apply"
fi

check "Dockerfile uses the shared bounded npm helper" \
  grep -Fq 'tools/npm-ci-with-retry.sh' "$ROOT/Dockerfile"
check "Dockerfile no longer has inline npm retry loops" \
  bash -c "! grep -Fq 'until npm ci' '$ROOT/Dockerfile'"
check "server ZIP includes the bounded npm helper" \
  grep -Fq 'tools/npm-ci-with-retry.sh' "$ROOT/deploy/server/build-server-zip.sh"
check "compose sets a configurable build network" \
  grep -Fq "network: \${DUMPBOX_BUILD_NETWORK:-host}" "$ROOT/deploy/server/docker-compose.yml"

# ---------------------------------------------------------------- npm helper
cat > "$BIN/npm" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$NPM_STUB_CALLS"
printf 'fetch=%s retries=%s audit=%s\n' \
  "${npm_config_fetch_timeout:-}" "${npm_config_fetch_retries:-}" \
  "${npm_config_audit:-}" >> "$NPM_STUB_ENV"
case "$NPM_STUB_MODE" in
  success) echo 'added 1 package'; exit 0 ;;
  transient-then-ok)
    if [ "$(wc -l < "$NPM_STUB_CALLS" | tr -d ' ')" -eq 1 ]; then
      echo 'npm error code ETIMEDOUT'; exit 1
    fi
    echo 'added 1 package'; exit 0 ;;
  transient) echo 'npm error code ECONNRESET'; exit 1 ;;
  permanent) echo 'npm error code E404'; exit 1 ;;
  hang) exec sleep 30 ;;
  *) echo 'unknown stub mode' >&2; exit 2 ;;
esac
STUB
chmod +x "$BIN/npm"
export PATH="$BIN:$PATH"
export NPM_CI_LOG="$TEST_ROOT/npm.log"
export NPM_STUB_CALLS="$TEST_ROOT/npm.calls"
export NPM_STUB_ENV="$TEST_ROOT/npm.env"
export NPM_CI_TIMEOUT_SECS=2
export NPM_CI_RETRY_DELAY_SECS=0
export NPM_CI_MAX_ATTEMPTS=2
HELPER="$ROOT/tools/npm-ci-with-retry.sh"

run_helper() {
  export NPM_STUB_MODE=$1
  : > "$NPM_STUB_CALLS"; : > "$NPM_STUB_ENV"; : > "$NPM_CI_LOG"
  local extra=()
  [ -z "${NPM_CI_EXTRA_ARGS:-}" ] || extra+=("$NPM_CI_EXTRA_ARGS")
  if sh "$HELPER" "${extra[@]}" > "$TEST_ROOT/helper.out" 2> "$TEST_ROOT/helper.err"; then
    HELPER_RC=0
  else
    HELPER_RC=$?
  fi
}
attempts() { wc -l < "$NPM_STUB_CALLS" | tr -d ' '; }

NPM_CI_EXTRA_ARGS=--omit=dev run_helper success
check "npm helper succeeds on a clean install" test "$HELPER_RC" -eq 0
check "npm helper prints npm output" grep -q 'added 1 package' "$TEST_ROOT/helper.out"
check "npm helper forwards --omit=dev" grep -q -- '--omit=dev' "$NPM_STUB_CALLS"
check "npm helper sets bounded fetch settings" \
  grep -q 'fetch=60000 retries=2 audit=false' "$NPM_STUB_ENV"

run_helper transient-then-ok
check "npm helper retries a transient failure" test "$HELPER_RC" -eq 0
check "npm helper made exactly two attempts" test "$(attempts)" -eq 2
check "npm helper reports the retry" grep -q 'retrying' "$TEST_ROOT/helper.err"

run_helper permanent
check "npm helper fails on a permanent error" test "$HELPER_RC" -ne 0
check "npm helper does not retry a permanent error" test "$(attempts)" -eq 1
check "npm helper explains why it stopped" grep -q 'not retrying' "$TEST_ROOT/helper.err"

run_helper hang
check "npm helper times out a stalled npm ci" \
  bash -c "test '$HELPER_RC' -eq 124 -o '$HELPER_RC' -eq 137"
check "npm helper retries a timeout" test "$(attempts)" -eq 2
check "npm helper reports the timeout" grep -q 'timeout' "$TEST_ROOT/helper.err"

NPM_CI_MAX_ATTEMPTS=2 run_helper transient
check "npm helper stops after the attempt limit" test "$HELPER_RC" -ne 0
check "npm helper honours NPM_CI_MAX_ATTEMPTS" test "$(attempts)" -eq 2

# ------------------------------------------------------------- guided install
cat > "$BIN/docker" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_CALLS"
cmd=""
for arg in "$@"; do
  case "$arg" in
    version|info|config|build|up|ps|inspect) [ -n "$cmd" ] || cmd=$arg ;;
  esac
done
case "$cmd" in
  version|info|config|up) exit 0 ;;
  build) [ "${DOCKER_BUILD_FAIL:-0}" = 1 ] && exit 7; exit 0 ;;
  ps) [ "${DOCKER_EXISTING_CONTAINER:-0}" = 1 ] && echo "${COMPOSE_PROJECT_NAME:-dumpbox-server}-server"; exit 0 ;;
  inspect) echo healthy; exit 0 ;;
  *) exit 0 ;;
esac
STUB
cat > "$BIN/curl" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$CURL_CALLS"
[ "${CURL_FAIL:-0}" = 1 ] && exit 7
exit 0
STUB
cat > "$BIN/openssl" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$OPENSSL_CALLS"
echo TEST_GENERATED_SECRET
STUB
chmod +x "$BIN/docker" "$BIN/curl" "$BIN/openssl"

export DOCKER_CALLS="$TEST_ROOT/docker.calls"
export CURL_CALLS="$TEST_ROOT/curl.calls"
export OPENSSL_CALLS="$TEST_ROOT/openssl.calls"
export DUMPBOX_DATA_DIR="$TEST_ROOT/data"
export DUMPBOX_STORAGE_DIR="$TEST_ROOT/storage"

make_bundle() {
  local dest=$1
  mkdir -p "$dest"
  cp -p "$ROOT/deploy/server/"*.sh "$dest/"
  cp -p "$ROOT/deploy/server/docker-compose.yml" "$dest/"
}

make_bundle "$TEST_ROOT/fresh"
: > "$DOCKER_CALLS"; : > "$CURL_CALLS"
if sh "$TEST_ROOT/fresh/install.sh" > "$TEST_ROOT/fresh.out" 2> "$TEST_ROOT/fresh.err"; then
  INSTALL_RC=0
else
  INSTALL_RC=$?
fi
check "fresh guided install completes with stubbed Docker" test "$INSTALL_RC" -eq 0
check "installer validates the compose file" grep -q 'config -q' "$DOCKER_CALLS"
check "installer builds the server image" grep -q 'build server' "$DOCKER_CALLS"
check "installer checks npm registry reachability" grep -q 'registry.npmjs.org' "$CURL_CALLS"
check "generated config defaults build network to host" \
  grep -q '^DUMPBOX_BUILD_NETWORK=host$' "$TEST_ROOT/fresh/.env"
check "generated secret is written to .env" \
  grep -q '^DUMPBOX_SESSION_SECRET=TEST_GENERATED_SECRET$' "$TEST_ROOT/fresh/.env"
check "generated .env is mode 0600" \
  test "$(stat -c %a "$TEST_ROOT/fresh/.env")" = 600

make_bundle "$TEST_ROOT/resume"
: > "$DOCKER_CALLS"
if DOCKER_BUILD_FAIL=1 sh "$TEST_ROOT/resume/install.sh" \
    > "$TEST_ROOT/resume-fail.out" 2> "$TEST_ROOT/resume-fail.err"; then
  INSTALL_RC=0
else
  INSTALL_RC=$?
fi
check "failed image build exits non-zero" test "$INSTALL_RC" -ne 0
check "failed build explains that config was preserved" \
  grep -q 'were preserved' "$TEST_ROOT/resume-fail.err"
check "failed build keeps .env for a retry" test -f "$TEST_ROOT/resume/.env"
SECRET_BEFORE=$(sed -n 's/^DUMPBOX_SESSION_SECRET=//p' "$TEST_ROOT/resume/.env" | head -1)
if DOCKER_BUILD_FAIL=0 sh "$TEST_ROOT/resume/install.sh" \
    > "$TEST_ROOT/resume-ok.out" 2> "$TEST_ROOT/resume-ok.err"; then
  INSTALL_RC=0
else
  INSTALL_RC=$?
fi
check "re-running after a failed build succeeds" test "$INSTALL_RC" -eq 0
check "re-run resumes from the existing config" \
  grep -q 'Resuming interrupted installation' "$TEST_ROOT/resume-ok.out"
check "resume keeps the original secret" \
  test "$(sed -n 's/^DUMPBOX_SESSION_SECRET=//p' "$TEST_ROOT/resume/.env" | head -1)" = "$SECRET_BEFORE"
check "resume does not refuse an existing generated config" \
  bash -c "! grep -q 'Configuration already exists' '$TEST_ROOT/resume-ok.err'"
check "resume rebuilds the image" test "$(grep -c 'build server' "$DOCKER_CALLS")" -ge 2

: > "$DOCKER_CALLS"
if DOCKER_EXISTING_CONTAINER=1 sh "$TEST_ROOT/resume/install.sh" \
    > "$TEST_ROOT/existing.out" 2> "$TEST_ROOT/existing.err"; then
  INSTALL_RC=0
else
  INSTALL_RC=$?
fi
check "installer refuses to overwrite a running installation" test "$INSTALL_RC" -ne 0
check "installer points to upgrade.sh" grep -q 'Use ./upgrade.sh' "$TEST_ROOT/existing.err"
check "installer does not build when a container exists" \
  bash -c "! grep -q 'build server' '$DOCKER_CALLS'"

echo "Docker installation tests passed (offline stubs; no real build or VM)."
