#!/bin/sh
# DumpBox SMB privileged-helper installer (run as root).
#
# Installs backend/helper/dumpbox-smb-helper into a protected system location,
# owned by root, mode 0755 (writable only by root). The application never
# writes this file; it only invokes it. This script provides safe install,
# verification, upgrade (with backup/rollback), and removal.
#
# Usage:
#   install-smb-helper.sh install      # install or upgrade (keeps .bak)
#   install-smb-helper.sh verify       # check ownership/perms/integrity
#   install-smb-helper.sh restore      # restore previous version from .bak
#   install-smb-helper.sh remove       # remove helper (keeps .bak)
set -eu

SRC="$(cd "$(dirname "$0")/.." && pwd)/backend/helper/dumpbox-smb-helper"
DEST_DIR="${DUMPBOX_TEST_HELPER_INSTALL_DIR:-/usr/local/libexec/dumpbox}"
DEST="${DEST_DIR}/smb-helper"
BAK="${DEST}.bak"

[ "$(id -u)" -eq 0 ] || { echo "run as root: sudo $0 $*" >&2; exit 1; }

require_src() {
  [ -f "$SRC" ] || { echo "missing helper source: $SRC" >&2; exit 1; }
  sh -n "$SRC" || { echo "helper source fails shell syntax check" >&2; exit 1; }
}

install_helper() {
  require_src
  mkdir -p "$DEST_DIR"
  if [ -f "$DEST" ]; then
    # Upgrade: preserve the current version for rollback.
    cp -p "$DEST" "$BAK"
  fi
  TMP="$DEST.tmp-$$"
  cp "$SRC" "$TMP"
  chmod 0755 "$TMP"
  chown root:root "$TMP"
  mv -f "$TMP" "$DEST"
  # Post-install verification.
  "$DEST" verify-self >/dev/null 2>&1 || { echo "post-install verify-self failed" >&2; exit 1; }
  MODE=$(stat -c '%a' "$DEST")
  OWNER=$(stat -c '%u:%g' "$DEST")
  echo "installed: $DEST (mode $MODE, owner $OWNER)"
}

verify_helper() {
  [ -f "$DEST" ] || { echo "helper missing: $DEST" >&2; exit 1; }
  OWNER=$(stat -c '%u:%g' "$DEST")
  MODE=$(stat -c '%a' "$DEST")
  [ "$OWNER" = "0:0" ] || { echo "helper not root-owned: $OWNER" >&2; exit 1; }
  case "$MODE" in
    755|700|750) ;;
    *) echo "helper mode unsafe: $MODE" >&2; exit 1 ;;
  esac
  "$DEST" verify-self >/dev/null 2>&1 || { echo "helper verify-self failed" >&2; exit 1; }
  echo "ok: $DEST (mode $MODE, owner $OWNER)"
}

restore_helper() {
  [ -f "$BAK" ] || { echo "no backup to restore: $BAK" >&2; exit 1; }
  rm -f "$DEST"
  mv "$BAK" "$DEST"
  verify_helper
}

remove_helper() {
  if [ -f "$DEST" ]; then
    cp -p "$DEST" "$BAK"
    rm -f "$DEST"
    echo "removed $DEST (backup kept at $BAK)"
  else
    echo "nothing to remove"
  fi
}

case "${1:-}" in
  install) install_helper ;;
  verify) verify_helper ;;
  restore) restore_helper ;;
  remove) remove_helper ;;
  *) echo "usage: $0 {install|verify|restore|remove}" >&2; exit 2 ;;
esac
