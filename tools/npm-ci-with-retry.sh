#!/bin/sh
# Bounded, retrying npm ci for Docker image builds.
# Docker's default bridge network can black-hole registry traffic, leaving npm
# ci waiting indefinitely. A per-attempt timeout turns that hang into a
# retryable failure, and npm's own fetch limits bound individual requests.
set -u

LOG=${NPM_CI_LOG:-/tmp/npm-ci.log}
MAX_ATTEMPTS=${NPM_CI_MAX_ATTEMPTS:-3}
TIMEOUT_SECS=${NPM_CI_TIMEOUT_SECS:-300}
RETRY_DELAY=${NPM_CI_RETRY_DELAY_SECS:-5}

export npm_config_fetch_timeout="${NPM_CI_FETCH_TIMEOUT_MS:-60000}"
export npm_config_fetch_retries="${NPM_CI_FETCH_RETRIES:-2}"
export npm_config_fetch_retry_maxtimeout="${NPM_CI_FETCH_RETRY_MAXTIMEOUT_MS:-20000}"
export npm_config_audit=false
export npm_config_fund=false

TRANSIENT_CODES='^(ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|EPIPE|ETIMEOUT|ERR_SOCKET_TIMEOUT)$'

attempt=1
while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  : > "$LOG"
  rc=0
  timeout --kill-after=15s "${TIMEOUT_SECS}s" npm ci "$@" > "$LOG" 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then
    cat "$LOG"
    exit 0
  fi

  cat "$LOG" >&2
  code=$(grep -Eo 'npm (error|ERR!) code [A-Za-z0-9_]+' "$LOG" | head -1 | awk '{print $4}')
  [ -n "$code" ] || code=unknown

  retry=no
  why="code $code"
  case "$rc" in
    124|137) retry=yes; why="a ${TIMEOUT_SECS}s timeout (stalled network)" ;;
  esac
  if printf '%s\n' "$code" | grep -Eq "$TRANSIENT_CODES"; then
    retry=yes
    why="transient error $code"
  fi

  if [ "$retry" = yes ] && [ "$attempt" -lt "$MAX_ATTEMPTS" ]; then
    echo "npm ci failed on attempt $attempt/$MAX_ATTEMPTS ($why, exit $rc); retrying in ${RETRY_DELAY}s..." >&2
    sleep "$RETRY_DELAY"
    attempt=$((attempt + 1))
    continue
  fi

  echo "ERROR: npm ci failed on attempt $attempt/$MAX_ATTEMPTS ($why, exit $rc); not retrying." >&2
  echo "If this was a network problem, rebuild the image with host networking:" >&2
  echo "  docker build --network=host -t dumpbox/server:1.0.0 ." >&2
  exit "$rc"
done

exit 1
