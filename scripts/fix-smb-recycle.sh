#!/usr/bin/env bash
# Host-side Samba configuration fix for the DumpBox share: stop intercepting
# SMB deletes with the `recycle` VFS so they reach DumpBox's own Trash
# lifecycle. Only the [dumpbox-vaidantkukreja] share is touched.
#
#   scripts/fix-smb-recycle.sh            # dry run (prints planned diff)
#   scripts/fix-smb-recycle.sh --apply    # backup, patch, testparm, reload
#   scripts/fix-smb-recycle.sh --file F   # operate on F instead of the host
#                                         # configuration (tests)
set -euo pipefail

CONF="${DUMPBOX_SMB_CONF:-/etc/samba/smb.conf.d/dumpbox.conf}"
SHARE="dumpbox-vaidantkukreja"
APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --file) CONF="$2"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ ! -r "$CONF" ] && [[ "$CONF" != /etc/samba/* ]]; then
  echo "cannot read $CONF" >&2
  exit 1
fi

# Read the share via the host helper when we (non-root) cannot open it.
if [ -r "$CONF" ]; then CONF_TEXT="$(cat "$CONF")"; else CONF_TEXT="$(pkexec cat "$CONF")"; fi

# Extract the target share block with a Python one-liner (safe, state-machine
# based, never touches other shares).
PLAN="$(CONF_TEXT="$CONF_TEXT" python3 - <<'PY'
import os, re, sys
text = os.environ['CONF_TEXT']
m = re.search(r'(?ms)^(\[' + re.escape('dumpbox-vaidantkukreja') + r'\]\n)(.*?)(?=^\[|\Z)', text)
if not m:
    print('ERROR: share section not found', file=sys.stderr)
    sys.exit(3)
before = m.group(2)
block = re.sub(r'(?m)^(\s*)vfs objects = .*$', r'\1vfs objects = streams_xattr', before)
block = re.sub(r'(?m)^\s*recycle:.*$\n?', '', block)
print('=== before ===')
print('[' + 'dumpbox-vaidantkukreja' + ']')
print(before, end='')
print('=== after ===')
print('[' + 'dumpbox-vaidantkukreja' + ']')
print(block, end='')
if block == before:
    print('NO-CHANGE', file=sys.stderr)
    sys.exit(0)
PY
)"

echo "$PLAN"

if [ "$APPLY" -ne 1 ]; then
  echo "dry run — re-run with --apply to modify $CONF"
  exit 0
fi

if printf '%s' "$PLAN" | grep -q 'ERROR:'; then
  echo "refusing to modify: $PLAN" >&2
  exit 3
fi

TS=$(date +%Y%m%dT%H%M%S)
BK="$CONF.bak-$TS"
if [[ "$CONF" == /etc/samba/* ]]; then
  pkexec cp --preserve=mode,ownership,timestamps "$CONF" "$BK"
  pkexec bash -c "python3 - '$CONF' <<'PY'
import re
path = '$CONF'
text = open(path, encoding='utf-8').read()
m = re.search(r'(?ms)^(\[' + re.escape('dumpbox-vaidantkukreja') + r'\]\n)(.*?)(?=^\[|\Z)', text)
assert m
block = re.sub(r'(?m)^(\s*)vfs objects = .*$', r'\1vfs objects = streams_xattr', m.group(2))
block = re.sub(r'(?m)^\s*recycle:.*$\n?', '', block)
open(path, 'w', encoding='utf-8').write(text[:m.start()] + m.group(1) + block + text[m.end():])
PY"
  pkexec testparm -s /etc/samba/smb.conf >/dev/null
  pkexec smbcontrol smbd reload-config >/dev/null
else
  cp -p "$CONF" "$BK"
  python3 - "$CONF" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
m = re.search(r'(?ms)^(\[' + re.escape('dumpbox-vaidantkukreja') + r'\]\n)(.*?)(?=^\[|\Z)', text)
assert m
block = re.sub(r'(?m)^(\s*)vfs objects = .*$', r'\1vfs objects = streams_xattr', m.group(2))
block = re.sub(r'(?m)^\s*recycle:.*$\n?', '', block)
open(path, 'w', encoding='utf-8').write(text[:m.start()] + m.group(1) + block + text[m.end():])
PY
fi
if [[ "$CONF" == /etc/samba/* ]]; then pkexec chmod 600 "$BK"; else chmod 600 "$BK"; fi
echo "backup written to $BK"
echo "share $SHARE now uses: vfs objects = streams_xattr (no recycle)"
