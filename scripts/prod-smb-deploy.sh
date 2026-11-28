#!/usr/bin/env bash
# DumpBox SMB — controlled production deploy (backup → dry-run → apply → verify)
#
# Run as root once (the script never touches anything beyond DumpBox's own
# Samba integration):
#   sudo bash scripts/prod-smb-deploy.sh
#
# Gates (each stops the run if it fails):
#   1. full timestamped backup of /etc/samba -> ~/dumpbox/backups/etc-samba-<ts>/
#      (tar, --same-owner --preserve-permissions --xattrs; verified by listing)
#   2. dry-run of scripts/prod-smb-apply.js must PASS (MERGED testparm OK)
#   3. apply via the reviewed production route: scripts/prod-smb-apply.js --apply
#      (writes fragment, relocates include to global context, restarts smbd)
#   4. post-deploy verification checklist (see end)
set -Eeuo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
FRAG=/etc/samba/smb.conf.d/dumpbox.conf
MAIN=/etc/samba/smb.conf
# Optional: set DUMPBOX_MOVIES_PATH to assert an existing unrelated share path
# is unchanged by this deploy. Left unset, the check is skipped (never assume a
# particular host layout).
MOVIES_PATH=${DUMPBOX_MOVIES_PATH:-}
# Test seam: point at a stub helper in isolated tests. Production uses the
# real protected install path.
SMB_HELPER=${DUMPBOX_SMB_HELPER_PATH:-/usr/local/libexec/dumpbox/smb-helper}

if [ "$(id -u)" -ne 0 ]; then
  echo "ABORT: run as root: sudo bash scripts/prod-smb-deploy.sh" >&2
  exit 1
fi

# --- unique backup dir (never overwrite) -----------------------------------
TS=$(date +%Y%m%dT%H%M%S)
BK="$REPO/backups/etc-samba-$TS"
n=1
while [ -e "$BK" ]; do BK="$REPO/backups/etc-samba-$TS-$n"; n=$((n+1)); done
mkdir -p "$BK"

echo "== [1/4] Backup /etc/samba -> $BK"
tar --same-owner --preserve-permissions --xattrs \
  -czf "$BK/etc-samba.tar.gz" -C / etc/samba
ls -l "$BK/etc-samba.tar.gz"
sha256sum "$BK/etc-samba.tar.gz" | tee "$BK/SHA256SUMS"
if ! tar -tzf "$BK/etc-samba.tar.gz" >/dev/null; then
  echo "BACKUP_VERIFY_FAILED: $BK/etc-samba.tar.gz" >&2
  exit 1
fi
echo "BACKUP_OK $BK"

echo "== [2/4] Dry-run (must validate merged config)"
cd "$REPO"
if ! node scripts/prod-smb-apply.js > "$BK/dry-run.log" 2>&1; then
  echo "DRYRUN_FAILED: see $BK/dry-run.log — NO CHANGES APPLIED." >&2
  exit 1
fi
echo "DRYRUN_OK (summary in $BK/dry-run.log)"

echo "== [3/4] Apply production repair (relocates include to global context; restarts smbd)"
# Record a precise pre-apply snapshot so rollback can restore both files
# byte-for-byte. Any failure below prints the exact recovery command.
if ! "$SMB_HELPER" backup-config > "$BK/helper-backup.log" 2>&1; then
  echo "BACKUP_CONFIG_FAILED: precise snapshot could not be recorded; see $BK/helper-backup.log" >&2
  echo "RECOVERY: fix the helper, then re-run this script. The full tar backup is still at $BK/etc-samba.tar.gz" >&2
  exit 1
fi
echo "PRECISE_BACKUP_OK (see $BK/helper-backup.log)"
if ! node scripts/prod-smb-apply.js --apply > "$BK/apply.log" 2>&1; then
  echo "APPLY_FAILED: service state may have changed; NO automatic rollback was performed." >&2
  echo "RECOVERY (operator, explicit): sudo $SMB_HELPER restore-config && sudo $SMB_HELPER reload" >&2
  echo "If restore fails, restore $BK/etc-samba.tar.gz (tar -xzf -C /) and reload smbd." >&2
  echo "Logs: $BK/apply.log ; backup: $BK" >&2
  exit 1
fi
echo "APPLY_OK (see $BK/apply.log)"

echo "== [4/4] Post-deploy verification"
echo "--- include placement (exactly one, inside the final [global] block)"
INC_LINE=$(grep -nE '^[[:space:]]*include[[:space:]]*=[[:space:]]*/etc/samba/smb.conf.d/dumpbox.conf[[:space:]]*$' "$MAIN" | head -1 || true)
INC_N=$(grep -cE '^[[:space:]]*include[[:space:]]*=[[:space:]]*/etc/samba/smb.conf.d/dumpbox.conf[[:space:]]*$' "$MAIN" || true)
LAST_SECTION_LINE=$(grep -nE '^[[:space:]]*\[[^]]+\]' "$MAIN" | tail -1 | cut -d: -f1 || true)
LAST_SECTION_NAME=$(grep -E '^[[:space:]]*\[[^]]+\]' "$MAIN" | tail -1 | tr -d '[:space:]' || true)
INC_POS=$(echo "$INC_LINE" | cut -d: -f1 || true)
echo "include_lines=$INC_N include_line=$INC_POS last_section=$LAST_SECTION_NAME@$LAST_SECTION_LINE ($INC_LINE)"
RECOVERY="sudo $SMB_HELPER restore-config && sudo $SMB_HELPER reload"
[ "$INC_N" = "1" ] || { echo "VERIFY_FAIL: include count $INC_N != 1" >&2; echo "RECOVERY: $RECOVERY" >&2; exit 1; }
[ -n "$INC_POS" ] && [ -n "$LAST_SECTION_LINE" ] && [ "$INC_POS" -gt "$LAST_SECTION_LINE" ] \
  && [ "$LAST_SECTION_NAME" = "[global]" ] \
  || { echo "VERIFY_FAIL: include is not the last entry of the final [global] block" >&2; echo "RECOVERY: $RECOVERY" >&2; exit 1; }

echo "--- no DumpBox include inside [Movies]"
MOVIES_INC=$(sed -n '/^\[Movies\]$/,/^\[/p' "$MAIN" | grep -cE 'include[[:space:]]*=[[:space:]]*/etc/samba/smb.conf.d/dumpbox.conf' || true)
echo "movies_include_lines=$MOVIES_INC"
[ "$MOVIES_INC" = "0" ] || { echo "VERIFY_FAIL: include inside Movies" >&2; echo "RECOVERY: $RECOVERY" >&2; exit 1; }

echo "--- Movies unchanged"
MOVIES_PATH_LIVE=$(sed -n '/^\[Movies\]$/,/^\[/p' "$MAIN" | grep -E '^[[:space:]]*path[[:space:]]*=' | head -1 | sed -E 's/^[[:space:]]*path[[:space:]]*=[[:space:]]*//' || true)
echo "movies_path=$MOVIES_PATH_LIVE"
if [ -n "$MOVIES_PATH" ]; then
  [ "$MOVIES_PATH_LIVE" = "$MOVIES_PATH" ] || { echo "VERIFY_FAIL: Movies path changed" >&2; echo "RECOVERY: $RECOVERY" >&2; exit 1; }
else
  echo "SKIP: DUMPBOX_MOVIES_PATH unset (comparison skipped)"
fi

echo "--- testparm (root) on live merged config"
if ! testparm -s "$MAIN" > /dev/null 2>&1; then
  echo "VERIFY_FAIL: testparm rejected $MAIN" >&2
  echo "RECOVERY: $RECOVERY" >&2
  exit 1
fi
echo "testparm OK"

echo "--- fragment state"
stat -c '%a %U:%G %s %n' "$FRAG" || { echo "VERIFY_FAIL: fragment missing" >&2; exit 1; }
[ "$(stat -c '%a' "$FRAG")" = "600" ] || echo "WARN: fragment mode not 0600"

echo "--- service"
if ! SERVICE_STATE=$(systemctl is-active smbd); then
  echo "VERIFY_FAIL: smbd is not active after deployment (state: $SERVICE_STATE)" >&2
  echo "RECOVERY: $RECOVERY" >&2
  exit 1
fi
echo "smbd: $SERVICE_STATE"
echo "listeners:"
ss -ltnp 2>/dev/null | grep -E ':445|:139' || true

echo "--- recent smbd errors"
JOURNAL_ERRS=$(journalctl -u smbd --since "-3 min" 2>/dev/null | grep -icE 'error|failed|panic|invalid' || true)
echo "recent_error_lines=$JOURNAL_ERRS"

echo "DEPLOY_RESULT=OK"
echo "NOTE: only Samba configuration was deployed. The DumpBox application process still runs the old source; see the repair report for staged app deployment."
echo "Backup: $BK"
chown -R "$(stat -c '%U' "$REPO")":"$(stat -c '%G' "$REPO")" "$BK" 2>/dev/null || true
