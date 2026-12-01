#!/bin/sh
# Register the DumpBox AppImage in the Linux application menu (idempotent).
# Usage: ./deploy/desktop/integrate-desktop.sh /absolute/path/to/DumpBox-1.1.0-x86_64.AppImage
set -eu

APP="${1:-}"
if [ -z "$APP" ]; then
  echo "Usage: $0 /path/to/DumpBox-1.1.0-x86_64.AppImage" >&2
  exit 2
fi
case "$APP" in
  /*) ;;
  *) echo "Please give an absolute path to the AppImage." >&2; exit 2 ;;
esac
if [ ! -f "$APP" ]; then
  echo "AppImage not found: $APP" >&2
  exit 2
fi
APP="$(cd "$(dirname "$APP")" && pwd)/$(basename "$APP")"
chmod +x "$APP"

HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
APPDIR="$DATA/applications"
ICONROOT="$DATA/icons/hicolor"
mkdir -p "$APPDIR" "$ICONROOT/128x128/apps"

# Same fixed id on every run: re-running replaces the entry, never duplicates it.
DESKTOP="$APPDIR/dumpbox.desktop"
awk -v cmd="\"$APP\"" '
  /^Exec=/ { print "Exec=" cmd; next }
  { print }
' "$HERE/dumpbox.desktop" > "$DESKTOP.tmp"
mv -f "$DESKTOP.tmp" "$DESKTOP"
chmod 644 "$DESKTOP"

cp -f "$HERE/dumpbox-icon.png" "$ICONROOT/128x128/apps/dumpbox.png"
chmod 644 "$ICONROOT/128x128/apps/dumpbox.png"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPDIR" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$ICONROOT" >/dev/null 2>&1 || true
fi
echo "DumpBox is registered in the application menu. Run it from there or with: gtk-launch dumpbox"
