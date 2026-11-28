#!/bin/sh
# dumpbox server - remove containers/config but keep user data by default.
set -eu
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
[ -f "$ENV_FILE" ] || { echo "ERROR: run install.sh first." >&2; exit 1; }

DELETE_CONFIG=0
REMOVE_IMAGE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --delete-config) DELETE_CONFIG=1; shift ;;
    --remove-image) REMOVE_IMAGE=1; shift ;;
    -h|--help) echo "Usage: $0 [--delete-config] [--remove-image]" >&2; exit 2 ;;
    *) echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

DATA_DIR=$(sed -n 's/^DUMPBOX_DATA_DIR=//p' "$ENV_FILE" | head -1)
STORAGE_DIR=$(sed -n 's/^DUMPBOX_STORAGE_DIR=//p' "$ENV_FILE" | head -1)
IMAGE=$(sed -n 's/^DUMPBOX_SERVER_IMAGE=//p' "$ENV_FILE" | head -1)
IMAGE=${IMAGE:-dumpbox/server:1.0.0}

echo "Stopping and removing dumpbox server containers..."
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" down --remove-orphans

if [ "$REMOVE_IMAGE" = 1 ]; then
  echo "Removing image $IMAGE (explicitly requested)..."
  docker image rm "$IMAGE" >/dev/null 2>&1 || echo "Image was already absent or in use; left untouched."
fi

if [ "$DELETE_CONFIG" = 1 ]; then
  cp -p -- "$ENV_FILE" "$ENV_FILE.uninstalled"
  rm -f -- "$ENV_FILE"
  echo "Configuration removed (a copy remains at $ENV_FILE.uninstalled for recovery)."
else
  echo "Configuration kept at $ENV_FILE so a future install can reuse the generated secret."
fi

echo
echo "Uninstall finished. User data was NOT deleted:"
echo "  $DATA_DIR"
echo "  $STORAGE_DIR"
echo "Delete it only if you are certain you no longer need it."
