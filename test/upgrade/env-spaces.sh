#!/usr/bin/env bash
# Upgrade script must reconstruct environment values containing spaces verbatim.
set -euo pipefail
IMAGE="$1"
ROOT="${DUMPBOX_REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
C="dumpbox-lab-upg-env"
BASE="${SMBVIEW_TEST_BASE:-${TMPDIR:-/tmp}/dumpbox-tests}/upg-env"
rm -rf "$BASE" && mkdir -p "$BASE/db" "$BASE/storage" "$BASE/view"
chmod 700 "$BASE/db" "$BASE/storage" "$BASE/view"
docker rm -f "$C" >/dev/null 2>&1 || true

docker run -d --name "$C" --network host --user 1000:1000 \
  -v "$ROOT/backend":/opt/dumpbox/backend:ro \
  -v "$BASE":/lab \
  -e DUMPBOX_DATA_DIR=/lab/db \
  -e DUMPBOX_STORAGE_DIR=/lab/storage \
  -e DUMPBOX_SESSION_SECRET='shh secret with spaces and $HOME *' \
  -e DUMPBOX_NOTE='line one with spaces' \
  -e DUMPBOX_REGISTRATION_ENABLED=false \
  -e HOST=127.0.0.1 \
  -e PORT=39090 \
  "$IMAGE" >/dev/null

export DUMPBOX_CONTAINER="$C"
export DUMPBOX_BACKUP_DIR="$BASE/backup"
export DUMPBOX_SMB_VIEW_ROOT=/lab/view

# Dry run must not change anything.
"$ROOT/test/../scripts/upgrade-smb-view.sh" > "$BASE/dry.log"
docker inspect -f '{{.State.Running}}' "$C" | grep -q true

# Real apply.
"$ROOT/test/../scripts/upgrade-smb-view.sh" --apply > "$BASE/apply.log"
docker inspect -f '{{.State.Health.Status}}' "$C" | grep -q healthy

# Backup directory must be 0700 (it contains the env snapshot incl. secret);
# snapshot files must be 0600.
BK="$(sed -n 's/^backup written to //p' "$BASE/apply.log" | head -1 | sed 's/ (container inspected.*//')"
[ -n "$BK" ] || { echo "apply.log missing backup path" >&2; exit 1; }
[ "$(stat -c %a "$BK")" = "700" ] || { echo "backup dir mode is not 700: $(stat -c %a "$BK")" >&2; exit 1; }
for f in "$BK"/*.json "$BK"/env.after.txt "$BK"/binds.after.txt; do
  [ -e "$f" ] || continue
  [ "$(stat -c %a "$f")" = "600" ] || { echo "backup file mode not 600: $f ($(stat -c %a "$f"))" >&2; exit 1; }
done

# Every original env value must survive verbatim (including spaces).
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$C" > "$BASE/env.after"
grep -Fq 'DUMPBOX_SESSION_SECRET=shh secret with spaces and $HOME *' "$BASE/env.after"
grep -Fq 'DUMPBOX_NOTE=line one with spaces' "$BASE/env.after"
grep -Fq 'DUMPBOX_SMB_VIRTUAL_NAMES=1' "$BASE/env.after"
grep -Fq 'DUMPBOX_SMB_VIEW_ROOT=/lab/view' "$BASE/env.after"
grep -Fq 'HOST=127.0.0.1' "$BASE/env.after"

# Binds preserved.
docker inspect -f '{{range .HostConfig.Binds}}{{println .}}{{end}}' "$C" | grep -Fq "$BASE:/lab"

# View vars are present exactly once.
[ "$(grep -c 'DUMPBOX_SMB_VIRTUAL_NAMES=1' "$BASE/env.after")" = "1" ]

# Normal success preserves the old container under its pre-smb-view name
# (rollback capability) and does NOT run it.
OLDN="$(docker ps -aq --filter name="$C-pre-smb-view-" | head -1)"
[ -n "$OLDN" ] || { echo "preserved pre-smb-view container missing after success" >&2; exit 1; }
docker inspect -f '{{.State.Running}}' "$OLDN" | grep -q false || { echo "preserved old container is running" >&2; exit 1; }

docker stop "$C" >/dev/null
docker rm "$C" >/dev/null
docker rm -f "$OLDN" >/dev/null 2>&1 || true
echo "env-spaces upgrade test passed"
