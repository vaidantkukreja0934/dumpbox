#!/bin/sh
# DumpBox container entrypoint.
# Ensures persistent volumes exist and are writable before starting, then
# execs the server so signals reach it directly (graceful shutdown).

set -eu

: "${DUMPBOX_DATA_DIR:=/data}"
: "${DUMPBOX_STORAGE_DIR:=/storage}"

for dir in "$DUMPBOX_DATA_DIR" "$DUMPBOX_STORAGE_DIR"; do
  if [ ! -d "$dir" ]; then
    mkdir -p "$dir"
  fi
  if [ ! -w "$dir" ]; then
    echo "DumpBox: $dir is not writable by the current user." >&2
    echo "DumpBox: mount the volume with the correct permissions (e.g. -u $(id -u):$(id -g))." >&2
    exit 1
  fi
done

# A genuinely new container volume pair gets one explicit first-install marker.
# An existing database or storage tree is never initialised silently.
if [ ! -f "$DUMPBOX_DATA_DIR/.dumpbox-initialize" ] && [ ! -f "$DUMPBOX_DATA_DIR/dumpbox.db" ]; then
  node scripts/mark-fresh-install.js \
    --data-dir "$DUMPBOX_DATA_DIR" --storage-dir "$DUMPBOX_STORAGE_DIR"
fi

exec node backend/server.js
