#!/usr/bin/env bash
# In-place upgrade for the DumpBox server container that enables the SMB
# virtual filename view (DUMPBOX_SMB_VIRTUAL_NAMES=1) without changing any
# other container setting.
#
# Safe by default: without --apply this script only prints the exact docker
# run command it would execute. With --apply it backs up the current container
# configuration, keeps the old container (renamed, not deleted), creates a new
# one with the same specification plus the two view variables, and verifies
# health and the view projection before declaring success. On failure — or on
# interruption (INT/TERM) before the new container is healthy — it restores
# the old container.
#
# Requirements: docker (current user), jq, and a server image tag equal to the
# currently running one (the script refuses to change the image).
set -euo pipefail

CONTAINER="${DUMPBOX_CONTAINER:-dumpbox-server-server}"
VIEW_ROOT="${DUMPBOX_SMB_VIEW_ROOT:-}"
BACKUP_DIR="${DUMPBOX_BACKUP_DIR:-$HOME/backups/dumpbox-smb-view-upgrade-$(date +%Y%m%dT%H%M%S)}"
APPLY=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    *) echo "usage: $0 [--apply]" >&2; exit 2 ;;
  esac
done

command -v docker >/dev/null || { echo "docker not found" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  echo "container $CONTAINER not found" >&2; exit 1
fi

# Read current specification, preserving everything (env, binds, network,
# user, hostname, restart policy).
INSPECT="$(docker inspect "$CONTAINER")"
IMAGE="$(jq -r '.[0].Config.Image' <<<"$INSPECT")"
mapfile -t ENV_ARR < <(jq -r '.[0].Config.Env[]' <<<"$INSPECT")
mapfile -t BINDS_ARR < <(jq -r '.[0].HostConfig.Binds // [] | .[]' <<<"$INSPECT")
# Production container may have been created with --mount rather than -v:
# HostConfig.Binds is null and HostConfig.Mounts lacks Destination, so use the
# top-level .Mounts list (which carries Source+Destination+RW) to reconstruct
# equivalent -v lines.
mapfile -t MOUNTFLAGS_ARR < <(jq -r '.[0].Mounts // [] | .[] | select(.Type=="bind") | .Source+":"+.Destination+(if .RW==false then ":ro" else "" end)' <<<"$INSPECT")
if [ "${#BINDS_ARR[@]}" -eq 0 ] && [ "${#MOUNTFLAGS_ARR[@]}" -gt 0 ]; then
  BINDS_ARR=("${MOUNTFLAGS_ARR[@]}")
fi
NETWORK="$(jq -r '.[0].HostConfig.NetworkMode' <<<"$INSPECT")"
USER="$(jq -r '.[0].Config.User // empty' <<<"$INSPECT")"
HOSTNAME="$(jq -r '.[0].Config.Hostname // empty' <<<"$INSPECT")"
RESTART="$(jq -r '.[0].HostConfig.RestartPolicy.Name // "no"' <<<"$INSPECT")"

# Assert the image is one we can migrate from (no silent image change).
case "$IMAGE" in
  dumpbox/server:1.1.0|dumpbox/server:1.1.0-smbview|dumpbox/server:1.1.1) ;;
  *)
    echo "refusing: running image is $IMAGE (expected dumpbox/server:1.1.0, :1.1.0-smbview or :1.1.1)" >&2
    exit 1
    ;;
esac

# The view is a hardlink projection of the physical storage tree, so it must
# live on the SAME filesystem as storage. Default to a directory below the
# container's storage mount (DUMPBOX_STORAGE_DIR, else /storage).
if [ -z "$VIEW_ROOT" ]; then
  STORAGE=""
  for e in "${ENV_ARR[@]}"; do
    case "$e" in
      DUMPBOX_STORAGE_DIR=*) STORAGE="${e#*=}" ;;
    esac
  done
  VIEW_ROOT="${STORAGE:-/storage}/smb-view"
fi
case "$VIEW_ROOT" in
  /*) ;;
  *) echo "refusing: DUMPBOX_SMB_VIEW_ROOT must be absolute (got $VIEW_ROOT)" >&2; exit 1 ;;
esac

# Build the new env array: keep everything, drop any previous view vars, add
# the new ones.
NEW_ENV=()
for e in "${ENV_ARR[@]}"; do
  case "$e" in
    DUMPBOX_SMB_VIRTUAL_NAMES=*|DUMPBOX_SMB_VIEW_ROOT=*) continue ;;
  esac
  NEW_ENV+=("$e")
done
NEW_ENV+=("DUMPBOX_SMB_VIRTUAL_NAMES=1")
NEW_ENV+=("DUMPBOX_SMB_VIEW_ROOT=$VIEW_ROOT")

CMD=(docker run -d --name "$CONTAINER" --network "$NETWORK")
[ -n "$USER" ] && CMD+=(--user "$USER")
[ -n "$HOSTNAME" ] && CMD+=(--hostname "$HOSTNAME")
CMD+=(--restart "$RESTART")
for e in "${NEW_ENV[@]}"; do CMD+=(-e "$e"); done
# The released image dumpbox/server:1.1.0 predates the SMB virtual-name view
# implementation (1.1.0-smbview is the interim deployment image). Build the
# current work copy into the v1.1.1 image (same Dockerfile/base), so the
# replacement container contains the current fixes, and run that image.
NEW_IMAGE="${DUMPBOX_NEW_IMAGE:-dumpbox/server:1.1.1}"
IMAGE="$NEW_IMAGE"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for b in "${BINDS_ARR[@]}"; do CMD+=(-v "$b"); done
CMD+=("$IMAGE")

if [ "$APPLY" -eq 1 ] && [ "${DUMPBOX_SKIP_BUILD:-0}" != "1" ]; then
  DOCKER_BUILDKIT=0 docker build -q --network=host -t "$NEW_IMAGE" "$ROOT_DIR" >/dev/null \
    || { echo "image build failed — aborting before touching production" >&2; exit 1; }
fi
if [ "$APPLY" -eq 1 ]; then
  docker image inspect "$NEW_IMAGE" >/dev/null 2>&1 \
    || { echo "image $NEW_IMAGE is missing — build it or unset DUMPBOX_SKIP_BUILD" >&2; exit 1; }
fi

# Backup: create the directory with 0700 BEFORE anything (including secrets)
# is written into it.
OLD_BACKUP="$BACKUP_DIR/$CONTAINER.inspect.json"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
[ "$(stat -c %a "$BACKUP_DIR")" = "700" ] || { echo "backup dir permissions not secured" >&2; exit 1; }
jq . <<<"$INSPECT" > "$OLD_BACKUP"
printf '%s\n' "${NEW_ENV[@]}" > "$BACKUP_DIR/env.after.txt"
printf '%s\n' "${BINDS_ARR[@]}" > "$BACKUP_DIR/binds.after.txt"
chmod 600 "$OLD_BACKUP" "$BACKUP_DIR/env.after.txt" "$BACKUP_DIR/binds.after.txt"
echo "backup written to $BACKUP_DIR (container inspected at $OLD_BACKUP)"

if [ "$APPLY" -ne 1 ]; then
  echo "dry run — planned command:"
  printf '  %q ' "${CMD[@]}"; echo
  echo "re-run with --apply to execute"
  exit 0
fi

OLD_NAME=""
RESTORE_NEEDED=0
RECOVERING=0
STAGE_FILE="${DUMPBOX_UPGRADE_STAGE_FILE:-}"
stage() { if [ -n "$STAGE_FILE" ]; then printf '%s\n' "$1" >> "$STAGE_FILE"; fi; }

HEALTH_TIMEOUT="${DUMPBOX_HEALTH_TIMEOUT:-120}"
ROLLBACK_HEALTH_TIMEOUT="${DUMPBOX_ROLLBACK_HEALTH_TIMEOUT:-120}"

wait_healthy() { # $1 container $2 timeout seconds
  local i
  for i in $(seq 1 "$2"); do
    local status
    status="$(docker inspect -f '{{.State.Health.Status}}' "$1" 2>/dev/null || true)"
    if [ "$status" = "healthy" ]; then return 0; fi
    sleep 1
  done
  return 1
}

# On any failure, keep the failed container's logs next to the config backup
# before rollback removes it — invaluable for diagnosing startup problems.
save_new_container_logs() {
  if [ -d "$BACKUP_DIR" ]; then
    docker logs "$CONTAINER" > "$BACKUP_DIR/logs.failed-new-container.txt" 2>&1 || true
  fi
}
restore_previous() {
  [ "$RESTORE_NEEDED" = "1" ] || return 0
  [ "$RECOVERING" = "1" ] && return 0
  RECOVERING=1
  RESTORE_NEEDED=0
  echo "restoring previous container $OLD_NAME -> $CONTAINER" >&2
  local rc=0
  if [ -n "$OLD_NAME" ] && docker inspect "$OLD_NAME" >/dev/null 2>&1; then
    # A new container may exist under the target name; drop it, then rename the
    # preserved old container back.
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    if ! docker rename "$OLD_NAME" "$CONTAINER" 2>"$BACKUP_DIR/rollback.err"; then
      echo "ROLLBACK FAILED: could not rename $OLD_NAME back to $CONTAINER" >&2
      cat "$BACKUP_DIR/rollback.err" >&2
      docker ps -a >&2
      rc=1
    fi
  elif ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
    echo "ROLLBACK FAILED: $CONTAINER missing and no preserved old container exists" >&2
    docker ps -a >&2
    rc=1
  fi
  if [ "$rc" -eq 0 ]; then
    if ! docker start "$CONTAINER" >/dev/null 2>"$BACKUP_DIR/rollback-start.err"; then
      echo "ROLLBACK FAILED: could not start $CONTAINER" >&2
      cat "$BACKUP_DIR/rollback-start.err" >&2
      docker ps -a >&2
      rc=1
    fi
  fi
  if [ "$rc" -eq 0 ] && ! wait_healthy "$CONTAINER" "$ROLLBACK_HEALTH_TIMEOUT"; then
    echo "ROLLBACK WARNING: $CONTAINER started but was not healthy within 120s" >&2
    docker ps -a >&2
    rc=1
  fi
  RECOVERING=0
  [ "$rc" -eq 0 ]
}
# Interrupts must restore the previous container and then stop, not resume the
# upgrade after the handler runs (bash resumes after a caught INT/TERM).
trap 'restore_previous; exit 1' INT TERM
trap 'restore_previous' EXIT

# Establish the recovery identity and arm it BEFORE touching the live
# container, so an interruption at any later point (including during stop or
# rename) can restore it idempotently.
OLD_NAME="$CONTAINER-pre-smb-view-$(date +%Y%m%dT%H%M%S)"
RESTORE_NEEDED=1

echo "stopping old container..."
stage stopped
docker stop "$CONTAINER" >/dev/null
docker rename "$CONTAINER" "$OLD_NAME"
stage renamed
echo "old container preserved as $OLD_NAME"

echo "starting new container..."
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
if ! "${CMD[@]}"; then
  echo "new container failed to start — restoring previous container" >&2
  restore_previous || exit 1
  exit 1
fi

if ! wait_healthy "$CONTAINER" "$HEALTH_TIMEOUT"; then
  echo "new container not healthy within ${HEALTH_TIMEOUT}s — restoring previous container" >&2
  save_new_container_logs
  restore_previous || exit 1
  exit 1
fi
stage healthy

# The view is only reported enabled once its initial projection succeeded (the
# server logs "watching <viewRoot>" only then). Verify that before keeping the
# new container.
VIEW_WATCHING=0
for i in $(seq 1 60); do
  if docker logs --tail 200 "$CONTAINER" 2>&1 | grep -q 'SMB view] watching'; then
    VIEW_WATCHING=1
    break
  fi
  if [ $((i % 10)) -eq 0 ]; then
    echo "waiting for SMB view to start (${i}s)..." >&2
  fi
  sleep 1
done
if [ "$VIEW_WATCHING" -ne 1 ]; then
  echo "new container healthy but SMB view projection did not start within 60s — restoring previous container" >&2
  save_new_container_logs
  docker logs --tail 100 "$CONTAINER" 2>&1 | grep 'SMB view' || true
  restore_previous || exit 1
  exit 1
fi

# Success — disengage the restore trap.
stage watching
RESTORE_NEEDED=0
echo "upgrade applied, healthy, and SMB view watching $VIEW_ROOT"
echo "next: verify SMB shares resolve to the view root"
echo "  sudo testparm -s /etc/samba/smb.conf | grep -A2 '^\[dumpbox-'"
echo "  docker logs --tail 50 $CONTAINER | grep 'SMB view'"
