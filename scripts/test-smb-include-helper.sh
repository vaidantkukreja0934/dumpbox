#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELPER="$ROOT/backend/helper/dumpbox-smb-helper"
BASE="$(mktemp -d /tmp/dumpbox-smb-include-helper-XXXXXX)"
trap 'rm -rf "$BASE"' EXIT
mkdir -p "$BASE/etc/samba/smb.conf.d" "$BASE/bin"
CONF="$BASE/etc/samba/smb.conf.d/dumpbox.conf"
MAIN="$BASE/etc/samba/smb.conf"
cat > "$MAIN" <<EOF2
[global]
   workgroup = WORKGROUP
   map to guest = Bad User
[Movies]
   path = /srv/movies
   read only = no
   include = $CONF
EOF2
cat > "$BASE/bin/testparm" <<'EOF2'
#!/bin/sh
exit 0
EOF2
chmod +x "$BASE/bin/testparm"
export PATH="$BASE/bin:$PATH"
export DUMPBOX_HELPER_ENV_CLEAN=1
export DUMPBOX_TEST_HELPER_BASE="$BASE"
export DUMPBOX_TEST_HELPER_ALLOW_NONROOT=1
printf '[global]\nsecurity = user\n[dumpbox-test]\npath = /srv/dumpbox\nread only = no\n' | "$HELPER" install-config >/dev/null
# The include must live in a [global] block that follows every named share, so
# neither [Movies] inherits it nor the earlier [global] overrides it.
[[ "$(grep -c "^include = $CONF$" "$MAIN")" -eq 1 ]]
[[ "$(grep -E '^\[[^]]+\]$' "$MAIN" | tail -n 1)" == "[global]" ]]
INC_LINE=$(grep -n "^include = $CONF$" "$MAIN" | cut -d: -f1)
LAST_SECTION=$(grep -nE '^\[[^]]+\]$' "$MAIN" | tail -n 1 | cut -d: -f1)
[[ "$INC_LINE" -gt "$LAST_SECTION" ]]
! sed -n '/^\[Movies\]/,/^\[/p' "$MAIN" | grep -q "include = $CONF"
grep -q '^\[Movies\]$' "$MAIN"
grep -q 'map to guest = Bad User' "$MAIN"
[[ "$(stat -c '%a' "$CONF")" == 600 ]]
printf '[global]\nsecurity = user\n[dumpbox-test]\npath = /srv/dumpbox\nread only = no\n' | "$HELPER" install-config >/dev/null
[[ "$(grep -c "^include = $CONF$" "$MAIN")" -eq 1 ]]
[[ "$(grep -cE '^\[global\]$' "$MAIN")" -eq 2 ]]
echo 'SMB helper include integration passed: trailing global block, Movies isolation, fragment permissions, idempotence.'
