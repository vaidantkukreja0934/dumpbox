#!/bin/sh
# dumpbox server - repeatable, recoverable upgrade. User data is never deleted.
set -eu
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
[ -f "$ENV_FILE" ] || { echo "ERROR: run install.sh first." >&2; exit 1; }

PROJECT=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE" | head -1)
PROJECT=${PROJECT:-dumpbox-server}
IMAGE=$(sed -n 's/^DUMPBOX_SERVER_IMAGE=//p' "$ENV_FILE" | head -1)
IMAGE=${IMAGE:-dumpbox/server:1.0.0}

echo "Step 1/4: backing up configuration and data..."
./backup.sh
BACKUP_DIR=${DUMPBOX_BACKUP_DIR:-$HOME/dumpbox-server-backups}
ARCHIVE=$(find "$BACKUP_DIR" -maxdepth 1 -name 'dumpbox-server-backup-*.tar.gz' -type f -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
[ -n "$ARCHIVE" ] || { echo "ERROR: backup archive was not created." >&2; exit 1; }

echo "Step 2/4: tagging the previous image for rollback..."
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker tag "$IMAGE" "${IMAGE%:*}:previous"
fi

echo "Step 3/4: rebuilding the pinned image with the current source..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" build server
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d server

echo "Step 4/4: checking health..."
i=0
while [ "$i" -lt 40 ]; do
  state=$(docker inspect --format '{{.State.Health.Status}}' "${PROJECT}-server" 2>/dev/null || echo starting)
  case "$state" in
    healthy) echo "Upgrade completed and the server is healthy."; exit 0 ;;
    unhealthy) break ;;
  esac
  i=$((i + 1))
  sleep 2
done

echo "ERROR: upgrade did not become healthy. Rolling back from $ARCHIVE" >&2
./restore.sh --archive "$ARCHIVE" --replace || true
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" start server >/dev/null 2>&1 || true
echo "Rollback attempted. Run ./doctor.sh and inspect logs before retrying." >&2
exit 1
