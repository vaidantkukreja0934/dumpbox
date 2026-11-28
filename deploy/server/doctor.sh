#!/bin/sh
# dumpbox server - non-destructive diagnostics. Never prints the session secret.
set -eu
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
[ -f "$ENV_FILE" ] || { echo "ERROR: run install.sh first." >&2; exit 1; }

# Read only the non-secret values we display.
COMPOSE_PROJECT_NAME=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE" | head -1)
DATA_DIR=$(sed -n 's/^DUMPBOX_DATA_DIR=//p' "$ENV_FILE" | head -1)
STORAGE_DIR=$(sed -n 's/^DUMPBOX_STORAGE_DIR=//p' "$ENV_FILE" | head -1)
PORT=$(sed -n 's/^DUMPBOX_HTTP_PORT=//p' "$ENV_FILE" | head -1)
PORT=${PORT:-3070}
HOST_VALUE=$(sed -n 's/^DUMPBOX_PUBLISH_HOST=//p' "$ENV_FILE" | head -1)
HOST_VALUE=${HOST_VALUE:-127.0.0.1}

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" config -q
echo "Compose configuration: OK"
for dir in "$DATA_DIR" "$STORAGE_DIR"; do
  [ -d "$dir" ] || { echo "ERROR: missing persistent directory: $dir" >&2; exit 1; }
  [ -w "$dir" ] || { echo "ERROR: not writable: $dir" >&2; exit 1; }
  echo "Persistent directory OK: $dir"
done
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" ps
state=$(docker inspect --format '{{.State.Health.Status}}' "${COMPOSE_PROJECT_NAME:-dumpbox-server}-server" 2>/dev/null || echo missing)
echo "Container health: $state"
code=$(curl -s -o /dev/null -w '%{http_code}' "http://${HOST_VALUE}:${PORT}/dumpbox/" 2>/dev/null || echo 000)
echo "Web endpoint: HTTP $code"
echo "Recent server logs (no secrets are printed by dumpbox itself):"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" logs --tail 30 server
