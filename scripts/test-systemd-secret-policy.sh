#!/usr/bin/env bash
# W-02: install.sh must keep the session secret out of the systemd unit.
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'chmod -R u+rwX "$TMP" 2>/dev/null || true; rm -rf -- "$TMP"' EXIT
REAL_NODE="$(command -v node)"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok   %s\n' "$*"; }

mkdir -p "$TMP/home" "$TMP/bin" "$TMP/archive/dumpbox/backend" "$TMP/archive/dumpbox/frontend" "$TMP/archive/dumpbox/scripts"
printf 'module.exports = {};\n' > "$TMP/archive/dumpbox/backend/server.js"
printf '{}\n' > "$TMP/archive/dumpbox/frontend/package.json"
printf 'exit 0\n' > "$TMP/archive/dumpbox/scripts/mark-fresh-install.js"
tar -czf "$TMP/dumpbox-project.tar.gz" -C "$TMP/archive" dumpbox
cp -- "$ROOT/install.sh" "$TMP/install.sh"

cat > "$TMP/bin/npm" <<'SH'
#!/bin/sh
exit 0
SH
cat > "$TMP/bin/systemctl" <<'SH'
#!/bin/sh
exit 0
SH
cat > "$TMP/bin/loginctl" <<'SH'
#!/bin/sh
exit 0
SH
cat > "$TMP/bin/node" <<SH
#!/bin/sh
for arg in "\$@"; do
  case "\$arg" in
    *mark-fresh-install.js) exit 0 ;;
  esac
done
exec "$REAL_NODE" "\$@"
SH
chmod +x "$TMP/bin/npm" "$TMP/bin/systemctl" "$TMP/bin/loginctl" "$TMP/bin/node"

HOME="$TMP/home" PATH="$TMP/bin:$PATH" DUMPBOX_INSTALL_DIR="$TMP/app" \
  bash "$TMP/install.sh" > "$TMP/install.log" 2>&1 || { cat "$TMP/install.log" >&2; fail 'offline install failed'; }

UNIT="$TMP/home/.config/systemd/user/dumpbox.service"
ENV_FILE="$TMP/app/.env"
[ -f "$UNIT" ] || fail 'service unit was not generated'
[ -f "$ENV_FILE" ] || fail 'protected environment file was not generated'

grep -q '^EnvironmentFile=' "$UNIT" || fail 'unit does not use EnvironmentFile='
if grep -q 'DUMPBOX_SESSION_SECRET=' "$UNIT"; then
  fail 'unit contains the session secret'
fi
ok 'unit keeps the session secret out of its contents'
grep -q "EnvironmentFile=$ENV_FILE" "$UNIT" || fail 'EnvironmentFile= does not point at the generated .env'
ok 'unit reads the generated environment file'

MODE="$(stat -c '%a' "$ENV_FILE")"
[ "$MODE" = 600 ] || fail "environment file mode is $MODE, expected 600"
ok 'environment file is mode 0600'
grep -q '^DUMPBOX_SESSION_SECRET=' "$ENV_FILE" || fail 'environment file has no session secret'
SECRET="$(sed -n 's/^DUMPBOX_SESSION_SECRET=//p' "$ENV_FILE" | head -1)"
[ "${#SECRET}" -ge 32 ] || fail 'generated secret is too short'
case "$SECRET" in
  *REPLACE*|*PLACEHOLDER*|*test*) fail 'generated secret looks like a placeholder' ;;
esac
ok 'generated secret is long and not a placeholder'

grep -q "^ExecStart=.*backend/server.js" "$UNIT" || fail 'unit has no ExecStart'
grep -q "^WorkingDirectory=$TMP/app" "$UNIT" || fail 'unit has no WorkingDirectory'
ok 'unit is otherwise complete'

EX="$(grep '^EnvironmentFile=' "$UNIT" | tail -1 | cut -d= -f2-)"
[ "$EX" = "$ENV_FILE" ] || fail 'unit environment file path mismatch'
ok 'installer regression checks passed'
