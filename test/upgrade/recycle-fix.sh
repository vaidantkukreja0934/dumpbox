#!/usr/bin/env bash
# Verify the host-side recycle removal helper targets ONLY the DumpBox share
# and keeps everything else intact. Runs without privileges against a scratch
# copy (--file mode).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
CONF="$TMP/smb.conf"
cat > "$CONF" <<'EOF'
[global]
   workgroup = WORKGROUP
[printers]
   path = /var/tmp
[dumpbox-vaidantkukreja]
   path = /storage/smb-view/u1
   comment = vaidantkukreja (DumpBox account)
   browseable = yes
   valid users = vaidantkukreja
   vfs objects = streams_xattr recycle
   recycle:repository = /storage/active/.recycle-u1
   recycle:keeptree = yes
   recycle:directory_mode = 0700
   recycle:file_mode = 0600
   recycle:versions = no
[othershare]
   path = /srv/other
   vfs objects = recycle
   recycle:repository = /srv/other/.recycle
EOF
"$ROOT/scripts/fix-smb-recycle.sh" --file "$CONF" --apply >/dev/null
grep -q 'path = /storage/smb-view/u1' "$CONF"
grep -q 'vfs objects = streams_xattr' "$CONF"
! grep -q 'recycle:' "$CONF" || { echo "FAIL: recycle directives remain" >&2; exit 1; }
! grep -q 'recycle' "$CONF" || { echo "FAIL: recycle mention remains in target share" >&2; exit 1; }
grep -q '^\[othershare\]' "$CONF"
grep -q 'vfs objects = recycle' "$CONF" || { echo "FAIL: other share was modified" >&2; exit 1; }
grep -q 'recycle:repository = /srv/other/.recycle' "$CONF"
grep -q 'workgroup = WORKGROUP' "$CONF"
ls "$CONF.bak-"* >/dev/null 2>&1 || { echo "FAIL: no timestamped backup created" >&2; exit 1; }
echo "recycle-fix test passed"
