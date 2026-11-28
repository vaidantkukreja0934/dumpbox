#!/bin/sh
# Remove only the files installed by integrate-desktop.sh. Idempotent.
set -eu
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
rm -f "$DATA/applications/dumpbox.desktop" \
      "$DATA/icons/hicolor/128x128/apps/dumpbox.png"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$DATA/applications" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$DATA/icons/hicolor" >/dev/null 2>&1 || true
fi
echo "DumpBox menu entry removed. The AppImage file itself was not deleted."
