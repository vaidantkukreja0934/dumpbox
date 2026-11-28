#!/bin/sh
# dumpbox server - status, start, stop, restart and logs.
set -eu
DIR=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"
[ -f "$ENV_FILE" ] || { echo "ERROR: run install.sh first." >&2; exit 1; }

ACTION=${1:-status}
case "$ACTION" in
  status)
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" ps
    ;;
  start|stop|restart|logs)
    shift || true
    if [ "$ACTION" = start ]; then
      docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d server "$@"
    else
      docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$ACTION" server "$@"
    fi
    ;;
  *)
    echo "Usage: $0 {status|start|stop|restart|logs [compose options]}" >&2
    exit 2
    ;;
esac
