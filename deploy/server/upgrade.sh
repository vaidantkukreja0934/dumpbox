#!/bin/sh
# dumpbox server - repeatable, recoverable upgrade. User data is never deleted.
set -eu
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
[ -f "$ENV_FILE" ] || { echo "ERROR: run install.sh first." >&2; exit 1; }

DEFAULT_IMAGE=dumpbox/server:1.1.1
LEGACY_IMAGE=dumpbox/server:1.0.0
PROJECT=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE" | head -1)
PROJECT=${PROJECT:-dumpbox-server}
IMAGE=$(sed -n 's/^DUMPBOX_SERVER_IMAGE=//p' "$ENV_FILE" | head -1)
# The image currently deployed (its name supplies the rollback tag).
ACTIVE=${IMAGE:-${DEFAULT_IMAGE%:*}}
case "$ACTIVE" in
  *:*) : ;;
  *) echo "ERROR: DUMPBOX_SERVER_IMAGE must include a tag so the previous image can be retained: $ACTIVE" >&2; exit 1 ;;
esac
PREVIOUS_IMAGE="${ACTIVE%:*}:previous"
# Upgrade target: installations that never pinned an image, or that still carry
# the v1.0.0 default tag, move to the new release tag. A custom pinned image is
# honoured unchanged.
TARGET=$IMAGE
MIGRATE_TAG=0
if [ -z "$IMAGE" ] || [ "$IMAGE" = "$LEGACY_IMAGE" ]; then
  TARGET=$DEFAULT_IMAGE
  MIGRATE_TAG=1
fi

compose() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }

set_env_value() {
  # Replace or append KEY=VALUE in .env; only the target line changes.
  key=$1 value=$2
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
  fi
}

wait_healthy() {
  label=$1
  i=0
  while [ "$i" -lt 40 ]; do
    state=$(docker inspect --format '{{.State.Health.Status}}' "${PROJECT}-server" 2>/dev/null || echo starting)
    case "$state" in
      healthy) echo "$label: server is healthy."; return 0 ;;
      unhealthy) echo "$label: server health check reported unhealthy." >&2; return 1 ;;
    esac
    i=$((i + 1))
    sleep 2
  done
  echo "$label: server did not become healthy in time. Run ./doctor.sh" >&2
  return 1
}

diagnose() {
  echo "--- upgrade failure diagnostics ---" >&2
  echo "Active image: $ACTIVE   Target image: $TARGET   Previous image: $PREVIOUS_IMAGE" >&2
  docker inspect --format '{{.State.Health.Status}}' "${PROJECT}-server" 2>/dev/null || echo "container state unavailable" >&2
  compose logs --tail 50 server >&2 2>/dev/null || echo "container logs unavailable" >&2
  echo "--- end diagnostics ---" >&2
}

echo "Step 1/4: backing up configuration and data..."
"$DIR/backup.sh"
BACKUP_DIR=${DUMPBOX_BACKUP_DIR:-$HOME/dumpbox-server-backups}
ARCHIVE=$(find "$BACKUP_DIR" -maxdepth 1 -name 'dumpbox-server-backup-*.tar.gz' -type f -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
[ -n "$ARCHIVE" ] || { echo "ERROR: backup archive was not created." >&2; exit 1; }

echo "Step 2/4: preserving the currently deployed image for rollback..."
HAD_PREVIOUS=0
if docker image inspect "$ACTIVE" >/dev/null 2>&1; then
  docker tag "$ACTIVE" "$PREVIOUS_IMAGE"
  HAD_PREVIOUS=1
else
  echo "WARNING: no currently deployed image was found; image-based rollback will be unavailable." >&2
fi

echo "Step 3/4: deploying the $TARGET image with the current source..."
# A legacy v1.0.0 default tag is migrated to the new release tag before the
# Compose build so the new image is tagged as the release it represents. If the
# upgrade fails, the original tag is restored below.
if [ "$MIGRATE_TAG" -eq 1 ]; then
  set_env_value DUMPBOX_SERVER_IMAGE "$TARGET"
fi
upgrade_failed=0
if ! compose build server || ! compose up -d server; then
  echo "ERROR: the new image could not be built or started." >&2
  upgrade_failed=1
elif ! wait_healthy "Upgrade"; then
  upgrade_failed=1
fi

if [ "$upgrade_failed" -eq 0 ]; then
  echo "Upgrade completed and the server is healthy."
  # Keep $PREVIOUS_IMAGE untouched: it is the only recovery image.
  exit 0
fi

echo "ERROR: upgrade failed. Rolling back from $ARCHIVE" >&2
rollback_failed=0

# Restore the previous image to the active reference. Never remove $PREVIOUS_IMAGE:
# it stays as the only recoverable copy even if the rest of the rollback fails.
if [ "$HAD_PREVIOUS" -eq 1 ]; then
  if docker image inspect "$PREVIOUS_IMAGE" >/dev/null 2>&1; then
    docker tag "$PREVIOUS_IMAGE" "$ACTIVE" || rollback_failed=1
  else
    echo "ERROR: previous image $PREVIOUS_IMAGE is missing; cannot restore the active image." >&2
    rollback_failed=1
  fi
else
  echo "ERROR: no prior image was available to restore." >&2
  rollback_failed=1
fi

# Restore the original image tag in .env when this upgrade was migrating tags.
if [ "$MIGRATE_TAG" -eq 1 ]; then
  if [ -n "$IMAGE" ]; then
    set_env_value DUMPBOX_SERVER_IMAGE "$IMAGE"
  else
    sed -i '/^DUMPBOX_SERVER_IMAGE=/d' "$ENV_FILE"
  fi
fi

if ! "$DIR/restore.sh" --archive "$ARCHIVE" --replace; then
  echo "ERROR: data restore from $ARCHIVE failed." >&2
  rollback_failed=1
fi

if ! compose up -d --force-recreate --no-deps server; then
  echo "ERROR: could not restart the server with the restored image." >&2
  rollback_failed=1
fi

if wait_healthy "Rollback"; then
  echo "Rollback complete; the server is healthy again with the previous image and data." >&2
else
  echo "ERROR: rollback health check failed." >&2
  rollback_failed=1
fi

if [ "$rollback_failed" -ne 0 ]; then
  echo "ERROR: rollback did not fully succeed. $PREVIOUS_IMAGE was retained for manual recovery." >&2
  diagnose || true
fi
exit 1
