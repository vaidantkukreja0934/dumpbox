#!/usr/bin/env bash
# Real SMB (host smbd + smbclient) against the integration lab. Verifies:
#  - an upload whose name matches the generated stored_name pattern survives,
#  - an SMB delete lands in the SAME flat trash layout the web UI uses.
set -euo pipefail
LAB="$1"; BASE="$2"
PORT=44598
USER=vaidantkukreja
PASS=testpass123
NT='1EFB50581482D84F9E57737B846A32B0'
SMB_CONF="$BASE/smb.conf"
PASSDB="$BASE/smbpasswd"
VIEW="$LAB/view/u1"

mkdir -p "$BASE/run" "$BASE/state" "$BASE/cache" "$BASE/private" "$BASE/ncalrpc" "$BASE/lock" "$BASE/pid" "$BASE/passdb"
cat > "$PASSDB" <<EOF
$USER:1000:XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX:$NT:[U          ]:LCT-$(date +%s):
EOF
cat > "$SMB_CONF" <<EOF
[global]
   workgroup = WORKGROUP
   server string = DumpBox test
   security = user
   map to guest = Never
   disable netbios = yes
   server min protocol = SMB2
   smb encrypt = required
   interfaces = 127.0.0.1
   bind interfaces only = yes
   smb ports = $PORT
   private dir = $BASE/private
   passdb backend = smbpasswd
   smb passwd file = $PASSDB
   state directory = $BASE/state
   cache directory = $BASE/cache
   ncalrpc dir = $BASE/ncalrpc
   lock directory = $BASE/lock
   pid directory = $BASE/pid
   log file = $BASE/log.smbd
   log level = 1
[dumpbox-$USER]
   path = $VIEW
   read only = no
   guest ok = no
   valid users = $USER
   force user = $USER
   force group = $USER
   create mask = 0600
   directory mask = 0700
   force create mode = 0600
   force directory mode = 0700
   hide dot files = yes
EOF

pkill -f "[s]mbd -F --no-process-group -s $SMB_CONF" 2>/dev/null || true
sleep 1
smbd -F --no-process-group -s "$SMB_CONF" --debug-stdout -d 0 > "$BASE/smbd.log" 2>&1 &
SMBD_PID=$!
for i in $(seq 1 10); do
  ss -ltn | grep -q ":$PORT " && break
  sleep 1
done
ss -ltn | grep -q ":$PORT " || { echo "smbd did not listen on $PORT" >&2; cat "$BASE/smbd.log" >&2; exit 1; }

gen='1796144636790-jqeqpqb1er-841f19540e.pdf'

# Reset rows left by a previous interrupted run of this scenario.
sqlite3 "$LAB/db/dumpbox.db" "DELETE FROM files WHERE original_name='$gen';"
rm -f "$VIEW/FILES/uploads/$gen"

printf 'generated-pattern real SMB upload\n' > "$BASE/$gen"
timeout 30 smbclient -s /dev/null -p "$PORT" "//127.0.0.1/dumpbox-$USER" -U "$USER%$PASS" \
  -c "mkdir FILES/uploads" >/dev/null 2>&1 || true
timeout 30 smbclient -s /dev/null -p "$PORT" "//127.0.0.1/dumpbox-$USER" -U "$USER%$PASS" \
  -c "put $BASE/$gen FILES/uploads/$gen" >/dev/null

sleep 6
[ -f "$VIEW/FILES/uploads/$gen" ] || { echo "FAIL: generated-pattern upload vanished" >&2; exit 1; }
row=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name='$gen' AND trashed_at IS NULL")
[ "$row" = "1" ] || { echo "FAIL: expected 1 active row for generated upload, got $row" >&2; exit 1; }
stored=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT stored_name FROM files WHERE original_name='$gen' AND trashed_at IS NULL")
[ -f "$LAB/storage/active/u1/FILES/uploads/$stored" ] || { echo "FAIL: adopted physical missing" >&2; exit 1; }
echo "generated-pattern SMB upload: OK"

timeout 30 smbclient -s /dev/null -p "$PORT" "//127.0.0.1/dumpbox-$USER" -U "$USER%$PASS" \
  -c "del FILES/uploads/$gen" >/dev/null
sleep 6
[ ! -f "$VIEW/FILES/uploads/$gen" ] || { echo "FAIL: view entry still present after SMB delete" >&2; exit 1; }
row2=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name='$gen' AND trashed_at IS NOT NULL")
[ "$row2" = "1" ] || { echo "FAIL: expected 1 trashed row, got $row2" >&2; exit 1; }
[ -f "$LAB/storage/trash/u1/$stored" ] || { echo "FAIL: flat trash file missing (u1/$stored)" >&2; exit 1; }
[ ! -f "$LAB/storage/active/u1/FILES/uploads/$stored" ] || { echo "FAIL: physical still active" >&2; exit 1; }
echo "SMB delete -> flat trash: OK"

# --- Restore after SMB delete via the web API (same fixture server) ---
APIPORT="${3:-39080}"
API="http://127.0.0.1:$APIPORT"
curl -s -c "$BASE/api.jar" -X POST "$API/api/login" \
  -H 'Content-Type: application/json' -H "Origin: $API" \
  --data '{"username":"vaidantkukreja","password":"LabOnly!2026"}' -o /dev/null
ROWID=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT id FROM files WHERE original_name='$gen' AND trashed_at IS NOT NULL")
[ -n "$ROWID" ] || { echo "FAIL: no trashed row id to restore" >&2; exit 1; }
timeout 30 curl -s -b "$BASE/api.jar" -X POST "$API/api/files/$ROWID/restore" \
  -H "Origin: $API" | grep -q '"ok":true' || { echo "FAIL: restore endpoint did not return ok" >&2; exit 1; }
sleep 6
[ -f "$VIEW/FILES/uploads/$gen" ] || { echo "FAIL: view link not recreated after restore" >&2; exit 1; }
act=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name='$gen' AND trashed_at IS NULL")
[ "$act" = "1" ] || { echo "FAIL: expected 1 active row after restore, got $act" >&2; exit 1; }
tr=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name='$gen' AND trashed_at IS NOT NULL")
[ "$tr" = "0" ] || { echo "FAIL: expected 0 trashed rows after restore, got $tr" >&2; exit 1; }
dl=$(timeout 30 curl -s -b "$BASE/api.jar" "$API/api/files/$ROWID/download")
[ "$dl" = "generated-pattern real SMB upload" ] || { echo "FAIL: download after restore differs" >&2; exit 1; }
echo "restore after SMB delete: OK"

# --- Permanent delete after another SMB delete ---
timeout 30 smbclient -s /dev/null -p "$PORT" "//127.0.0.1/dumpbox-$USER" -U "$USER%$PASS" \
  -c "del FILES/uploads/$gen" >/dev/null
sleep 6
tr=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name='$gen' AND trashed_at IS NOT NULL")
[ "$tr" = "1" ] || { echo "FAIL: expected 1 trashed row before permanent delete, got $tr" >&2; exit 1; }
code=$(timeout 30 curl -s -o /dev/null -w '%{http_code}' -b "$BASE/api.jar" -X DELETE "$API/api/files/$ROWID" -H "Origin: $API")
[ "$code" = "200" ] || [ "$code" = "204" ] || { echo "FAIL: permanent delete returned $code" >&2; exit 1; }
sleep 6
[ ! -f "$VIEW/FILES/uploads/$gen" ] || { echo "FAIL: view ghost after permanent delete" >&2; exit 1; }
gone=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name='$gen'")
[ "$gone" = "0" ] || { echo "FAIL: row still exists after permanent delete, $gone" >&2; exit 1; }
echo "permanent delete after SMB delete: OK"

# --- Concurrent operations: several quick SMB uploads + rapid deletes ---
CONC=5
: > "$BASE/concurrent.log"
pids=()
for i in $(seq 1 $CONC); do
  name="conc-$i-$(date +%s%N).txt"
  printf 'concurrent payload %s\n' "$i" > "$BASE/$name"
  timeout 30 smbclient -s /dev/null -p "$PORT" "//127.0.0.1/dumpbox-$USER" -U "$USER%$PASS" \
    -c "put $BASE/$name FILES/uploads/$name" >/dev/null 2>&1 &
  pids+=($!)
done
wait "${pids[@]}"
sleep 7
sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name LIKE 'conc-%' AND trashed_at IS NULL" > "$BASE/concurrent-active.txt"
pids=()
for i in $(seq 1 $CONC); do
  name="conc-$i-*.txt"
  timeout 30 smbclient -s /dev/null -p "$PORT" "//127.0.0.1/dumpbox-$USER" -U "$USER%$PASS" \
    -c "del FILES/uploads/$name" >/dev/null 2>&1 &
  pids+=($!)
done
wait "${pids[@]}"
sleep 8
cact=$(cat "$BASE/concurrent-active.txt")
[ "$cact" = "$CONC" ] || { echo "FAIL: expected $CONC concurrent active rows before deletes, got $cact" >&2; exit 1; }
ctr=$(sqlite3 -readonly "$LAB/db/dumpbox.db" "SELECT COUNT(*) FROM files WHERE original_name LIKE 'conc-%' AND trashed_at IS NOT NULL")
[ "$ctr" = "$CONC" ] || { echo "FAIL: expected $CONC trashed rows after concurrent deletes, got $ctr" >&2; exit 1; }
echo "concurrent upload/delete batch: OK"

if [ -n "${SMBD_PID:-}" ]; then kill "$SMBD_PID" 2>/dev/null || true; fi
echo "smb-system tests passed"
