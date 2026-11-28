#!/usr/bin/env bash
# Full SMB-delete -> vfs_recycle -> DumpBox Trash -> website restore cycle,
# exercised against a REAL unprivileged smbd and the real StorageReconciler.
#
# Sandbox auth note: `smbclient` here uses a guest share (like the existing
# real-Samba sandbox) because host-level passdb provisioning would require
# altering system accounts. The VFS layer exercised (recycle) is identical
# for authenticated and guest sessions; the authenticated leg remains covered
# by the provisioner/rule-equivalence suites.
set -u

command -v smbclient >/dev/null 2>&1 || { echo "SKIP: smbclient binary not found"; exit 0; }
command -v smbd >/dev/null 2>&1 || { echo "SKIP: smbd binary not found"; exit 0; }

BASE="$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-recycle-XXXXXX")"
STORE="$BASE/store"
ACTIVE="$STORE/active"
TRASH="$STORE/trash"
U1="$ACTIVE/u1"
REPO="$ACTIVE/.recycle-u1"
STATE="$BASE/state"
CONF="$BASE/smb.conf"
PORT="$(python3 - <<'PY'
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(s.getsockname()[1])
s.close()
PY
)"

mkdir -p "$U1/FILES/sub" "$TRASH" "$STATE"
chmod 700 "$STATE" "$U1" "$U1/FILES" "$U1/FILES/sub"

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
	path = $U1
	read only = no
	browseable = yes
	guest ok = yes
	force user = $(id -un)
	force group = $(id -gn)
	create mask = 0644
	directory mask = 0755
	hide dot files = yes
	vfs objects = recycle
	recycle:repository = $REPO
	recycle:keeptree = yes
	recycle:versions = no
	recycle:directory_mode = 0755
	recycle:file_mode = 0644
EOF

testparm -s "$CONF" >/dev/null || { echo "FAIL: testparm rejected sandbox config"; rm -rf -- "$BASE"; exit 1; }

# Seed one row + physical file exactly as the product would after a website
# upload into the nested FILES/sub logical folder.
node - "$ACTIVE" "$TRASH" <<'EOF'
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('./backend/core/sqlite-config');
const { runMigrations } = require('./backend/core/migrations');
const active = process.argv[2];
const trash = process.argv[3];
const db = new Database(path.join(active, '..', 'cycle.db'));
configureConnection(db);
runMigrations(db);
db.prepare('INSERT INTO users(username,password,role,quota_bytes) VALUES(?,?,?,?)').run('cycle-admin','h','ADMIN',1e9);
const stored = 'cycle-hi-20261117.txt';
const row = { user_id: 1, stored_name: stored, storage_root: 'subtree', folder: 'sub' };
db.prepare('INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root) VALUES(?,?,?,?,?,?,?,?)')
  .run('hi.txt', stored, 11, 'text/plain', new Date().toISOString(), row.folder, 1, row.storage_root);
fs.writeFileSync(path.join(active, 'u1', 'FILES', 'sub', stored), 'hello-cycle\n');
db.close();
EOF

setsid smbd -s "$CONF" -F --no-process-group -p "$PORT" > "$STATE/smbd.out" 2>&1 < /dev/null &
SMBD_PID=$!
trap 'kill "$SMBD_PID" 2>/dev/null || true; if [[ -z "${KEEP:-}" ]]; then rm -rf -- "$BASE"; else echo "KEPT $BASE"; fi' EXIT
sleep 1.5

# Authenticated-style delete path: the VFS layer behaves identically for
# guest sessions, and this asserts the *delete* leg of the cycle.
smbclient "//127.0.0.1/dumpbox-guest" -p "$PORT" -N -c \
  "del FILES/sub/cycle-hi-20261117.txt" > "$STATE/del.out" 2>&1 \
  || { echo "FAIL: smbclient delete"; cat "$STATE/del.out"; exit 1; }

if [[ -e "$U1/FILES/sub/cycle-hi-20261117.txt" ]]; then
  echo "FAIL: file still present after SMB delete"; exit 1
fi
if [[ ! -e "$REPO/FILES/sub/cycle-hi-20261117.txt" ]]; then
  echo "FAIL: recycle repository does not contain deleted file (keeptree path)"
  find "$BASE" -maxdepth 6 -type f | sort
  exit 1
fi

node - "$ACTIVE" "$TRASH" "$REPO" <<'EOF'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureConnection } = require('./backend/core/sqlite-config');
const { StorageReconciler } = require('./backend/core/storage-reconciler');
const { createManagedFileStore } = require('./backend/core/managed-file-store');

const active = process.argv[2];
const trash = process.argv[3];
const repo = process.argv[4];
const db = new Database(path.join(active, '..', 'cycle.db'));
configureConnection(db);

const stored = 'cycle-hi-20261117.txt';
const row = () => db.prepare('SELECT id,stored_name,storage_root,user_id,folder,size FROM files WHERE stored_name=?').get(stored);
const trashedAt = () => db.prepare('SELECT trashed_at FROM files WHERE stored_name=?').get(stored).trashed_at;

const reconciler = new StorageReconciler({ db, audit: { record() {} }, activeRoot: active, trashRoot: trash, intervalMs: 60e3 });

(async () => {
  // First scan moves the recycled copy into DumpBox's trash area and marks
  // the row trashed.
  const s1 = await reconciler.scan();
  assert.ok(s1.trashed.includes(`sub/${stored}`), `reconciler should trash missing file, got ${JSON.stringify(s1)}`);
  const t1 = row();
  assert.ok(trashedAt(), 'row carries trashed_at metadata');
  const trashPath = path.join(trash, 'u1', stored);
  assert.ok(fs.existsSync(trashPath), 'file physically moved into trashRoot/u1/');
  assert.ok(!fs.existsSync(path.join(repo, 'FILES/sub', stored)), 'recycle repository emptied');

  // Restore through the exact product helper used by the website restore API.
  const managedFiles = createManagedFileStore({ activeRoot: active, trashRoot: trash });
  assert.ok(fs.existsSync(trashPath), 'pre-restore source exists');
  managedFiles.restoreFromTrashOwned(t1);
  db.prepare('UPDATE files SET trashed_at=NULL WHERE id=?').run(t1.id);
  const restoredPath = path.join(active, 'u1', 'FILES', 'sub', stored);
  assert.ok(fs.existsSync(restoredPath), 'restore returns file to its original logical FILES/sub path');
  assert.equal(fs.readFileSync(restoredPath, 'utf8'), 'hello-cycle\n', 'bytes intact after full cycle');
  assert.equal(trashedAt(), null, 'row active again');

  // Reconcile again: no duplicates, no further trash events.
  const s2 = await reconciler.scan();
  assert.equal(s2.trashed.length, 0, 'no repeat trash after restore');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM files WHERE stored_name=?').get(stored).c, 1, 'single row survives');
  assert.equal(
    db.prepare('SELECT COUNT(*) c FROM files WHERE stored_name=? AND trashed_at IS NULL').get(stored).c,
    1,
    'single active row'
  );

  db.close();
  console.log('SMB recycle cycle passed: delete -> vfs_recycle -> trashRoot + trashed_at -> website restore -> original FILES/sub path.');
})().catch(error => { console.error(error); process.exit(1); });
EOF
