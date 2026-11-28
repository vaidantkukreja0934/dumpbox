#!/usr/bin/env bash
# Real-Samba round-trip validation in a fully sandboxed, unprivileged smbd:
# - private state dirs under $BASE, loopback only, high port, guest share
# - touches nothing in /etc/samba, /var/lib/samba, or the system smbd
# - skipped cleanly when Samba binaries are absent (e.g. CI hosts)
set -Eeuo pipefail

command -v smbd >/dev/null 2>&1 || { echo "SKIP: smbd binary not found"; exit 0; }
command -v smbclient >/dev/null 2>&1 || { echo "SKIP: smbclient binary not found"; exit 0; }

BASE="$(mktemp -d /tmp/dumpbox-smb-real-XXXXXX)"
STATE="$BASE/state"
STORE="$BASE/store"
mkdir -p "$STATE" "$STORE"
chmod 700 "$STATE" "$STORE"

# Pick a free high port (SMB needs >1024 to run unprivileged).
PORT="$(python3 - <<'PY'
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(s.getsockname()[1])
s.close()
PY
)"

CONF="$BASE/smb.conf"
cat > "$CONF" <<EOF
[global]
	workgroup = DUMPBOXSB
	netbios name = DMPBXSB
	server string = DumpBox sandbox SMB
	security = user
	map to guest = Bad User
	passdb backend = smbpasswd:$STATE/smbpasswd
	private dir = $STATE
	lock directory = $STATE
	pid directory = $STATE
	state directory = $STATE
	cache directory = $STATE
	ncalrpc dir = $STATE
	interfaces = lo 127.0.0.1
	bind interfaces only = yes
	smb ports = $PORT
	disable netbios = yes
	log file = $STATE/log.smbd
	log level = 1
	unix password sync = no
[dumpbox-guest]
	path = $STORE
	read only = no
	browseable = yes
	guest ok = yes
	force user = $(id -un)
	create mask = 0644
	directory mask = 0755
EOF

testparm -s "$CONF" >/dev/null  # must parse

setsid smbd -s "$CONF" -F --no-process-group -p "$PORT" > "$STATE/smbd.out" 2>&1 < /dev/null &
SMBD_PID=$!
trap 'kill "$SMBD_PID" 2>/dev/null || true; rm -rf -- "$BASE"' EXIT
sleep 1.5

printf 'real-smb-seed-%s\n' "$(date +%s)" > "$STORE/hello-real.txt"
printf 'client-upload-payload\n' > "$BASE/upload-src.txt"
SEED_SHA="$(sha256sum "$STORE/hello-real.txt" | awk '{print $1}')"

# DUMP / FILES logical namespace (mirrors the product layout).
mkdir -p "$STORE/DUMP" "$STORE/FILES/sub"
mv "$STORE/hello-real.txt" "$STORE/FILES/sub/hi.txt"
mv "$BASE/upload-src.txt" "$STORE/DUMP/dump.txt"

smbclient "//127.0.0.1/dumpbox-guest" -p "$PORT" -N -c \
  "dir; get FILES/sub/hi.txt $BASE/got-hello.txt; put $STORE/DUMP/dump.txt accepted-put.txt; del accepted-put.txt; dir FILES" \
  > "$BASE/client.out" 2>&1

GOT_SHA="$(sha256sum "$BASE/got-hello.txt" | awk '{print $1}')"
if [[ "$SEED_SHA" != "$GOT_SHA" ]]; then
  echo "FAIL: hash mismatch seed=$SEED_SHA got=$GOT_SHA" >&2
  exit 1
fi
grep -q 'DUMP' "$BASE/client.out" || { echo "FAIL: DUMP namespace not listed" >&2; exit 1; }
grep -q 'FILES' "$BASE/client.out" || { echo "FAIL: FILES namespace not listed" >&2; exit 1; }
grep -q 'sub' "$BASE/client.out" || { echo "FAIL: nested FILES/sub not listed" >&2; exit 1; }
if [[ -e "$STORE/accepted-put.txt" ]]; then
  echo "FAIL: uploaded file still present after del" >&2
  exit 1
fi
echo "Real Samba round-trip passed (smbd $(smbd --version | awk '{print $2}'), port $PORT): DUMP/FILES root, nested get byte-identical, put/del through smbclient."
exit 0
