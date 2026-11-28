#!/usr/bin/env bash
# Sandbox verification of the REAL privileged helper
# (backend/helper/dumpbox-smb-helper). Runs the actual helper binary with
# sandbox seams and stub tools on PATH; never touches the live host.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELPER="$ROOT/backend/helper/dumpbox-smb-helper"
BASE="$(mktemp -d /tmp/dumpbox-helper-sandbox-XXXXXX)"
trap 'rm -rf "$BASE"' EXIT

mkdir -p "$BASE/etc/samba/smb.conf.d"
printf '[global]\n   workgroup = WORKGROUP\n   server string = Test host\n[Movies]\n   path = /tmp/movies\n   read only = yes\n' > "$BASE/etc/samba/smb.conf"

# ---- stub tools on a private PATH ----
BIN="$BASE/bin"; mkdir -p "$BIN"
cat > "$BIN/testparm" <<'EOF'
#!/bin/sh
# Accept "testparm -s <file>": the file is the last positional argument.
for last; do :; done
f="$last"
[ -f "$f" ] || { echo "no such file: $f" >&2; exit 1; }
grep -q '^\[' "$f" || { echo "no sections" >&2; exit 1; }
exit 0
EOF
cat > "$BIN/systemctl" <<'EOF'
#!/bin/sh
if [ "${STUB_FAIL_SERVICE:-0}" = "1" ]; then
  echo "inactive"
  exit 0
fi
case "${1:-}" in
  reload) echo "DMPBOX_STATE_RELOADED"; exit 0 ;;
  restart|start) echo active; exit 0 ;;
  is-active) echo active; exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat > "$BIN/smbcontrol" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$BIN/smbpasswd" <<'EOF'
#!/bin/sh
# Capture argv + stdin length for later assertions.
echo "$@" > "$SMBPASSWD_ARGV_FILE"
len=$(wc -c < /dev/stdin)
echo "$len" > "$SMBPASSWD_STDIN_LEN_FILE"
# -x unset: always succeed; -a: succeed unless FAIL_ACCOUNT.
case "${1:-}" in
  -x) exit 0 ;;
  -a) [ "${STUB_FAIL_ACCOUNT:-0}" = "1" ] && exit 1 || exit 0 ;;
  *) exit 1 ;;
esac
EOF
cat > "$BIN/pdbedit" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "-L" ]; then printf 'alice:1000:Alice\n'; fi
exit 0
EOF
chmod +x "$BIN"/*
export PATH="$BIN:$PATH"
export DUMPBOX_TEST_HELPER_BASE="$BASE"
export DUMPBOX_TEST_HELPER_ALLOW_NONROOT=1
export SMBPASSWD_ARGV_FILE="$BASE/smbpasswd.argv"
export SMBPASSWD_STDIN_LEN_FILE="$BASE/smbpasswd.stdinlen"

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1"; }

# ---- 1. ping / unknown op / extra args / bad username ----
"$HELPER" ping >/dev/null 2>&1 && ok "ping ok" || bad "ping ok"
if "$HELPER" frobnicate >/dev/null 2>&1; then bad "unknown operation rejected"; else ok "unknown operation rejected"; fi
if "$HELPER" install-config extra >/dev/null 2>&1; then bad "install-config rejects extra args"; else ok "install-config rejects extra args"; fi
if printf 'x' | "$HELPER" provision-account 'bad/name' >/dev/null 2>&1; then bad "invalid username rejected"; else ok "invalid username rejected"; fi
if printf 'x' | "$HELPER" provision-account "$(printf 'a%.0s' {1..90})" >/dev/null 2>&1; then bad "overlong username rejected"; else ok "overlong username rejected"; fi

# ---- 2. install-config success: fragment, include, backup, idempotency ----
CONF="$BASE/etc/samba/smb.conf.d/dumpbox.conf"
MAIN="$BASE/etc/samba/smb.conf"
printf '[global]\n   workgroup = WORKGROUP\n[dumpbox-alice]\n   path = /x/u1\n' | "$HELPER" install-config > "$BASE/install.out" 2>&1
if [ $? -eq 0 ] && grep -q 'DMPBOX_STATE_INSTALLED' "$BASE/install.out" && grep -q 'DMPBOX_OK_INSTALL_CONFIG' "$BASE/install.out"; then
  ok "install-config success markers"
else bad "install-config success markers"; fi
[ -f "$CONF" ] && ok "fragment installed" || bad "fragment installed"
mode=$(stat -c '%a' "$CONF"); [ "$mode" = "600" ] && ok "fragment mode 0600" || bad "fragment mode 0600 ($mode)"
grep -q '^# DumpBox SMB include (global context)' "$MAIN" && grep -q "^include = $CONF$" "$MAIN" && ok "include placed in a [global] block" || bad "include placed in a [global] block"
include_line=$(grep -n -m1 "^include = $CONF$" "$MAIN" | cut -d: -f1)
last_section_line=$(grep -nE '^\[[^]]+\]' "$MAIN" | tail -1 | cut -d: -f1)
last_section=$(grep -E '^\[[^]]+\]' "$MAIN" | tail -1)
[ -n "$include_line" ] && [ -n "$last_section_line" ] && [ "$include_line" -gt "$last_section_line" ] && [ "$last_section" = "[global]" ] && ok "include follows every share in a final [global] block" || bad "include follows every share in a final [global] block"
[ "$(grep -c "^include = $CONF$" "$MAIN")" -eq 1 ] && ok "exactly one DumpBox include" || bad "exactly one DumpBox include"
ls "$MAIN".dumpbox-bak-* >/dev/null 2>&1 && ok "main conf backed up" || bad "main conf backed up"
grep -q '^\[Movies\]' "$MAIN" && ok "unrelated [Movies] preserved" || bad "unrelated [Movies] preserved"
# idempotent re-install: no duplicate include
prev=$(grep -c "include = $CONF" "$MAIN")
printf '[global]\n' | "$HELPER" install-config >/dev/null 2>&1
after=$(grep -c "include = $CONF" "$MAIN")
[ "$after" = "$prev" ] && ok "install-config idempotent (no dup include)" || bad "install-config idempotent (no dup include: $prev->$after)"

# ---- 3. install-config failure: testparm rejects -> nothing touched ----
SIZE_BEFORE=$(wc -c < "$CONF")
printf 'this is not a smb conf' | "$HELPER" install-config >/dev/null 2>&1
if [ $? -ne 0 ]; then ok "testparm failure rejected"; else bad "testparm failure rejected"; fi
SIZE_AFTER=$(wc -c < "$CONF")
[ "$SIZE_AFTER" = "$SIZE_BEFORE" ] && ok "fragment unchanged on failure" || bad "fragment unchanged on failure"

# ---- 4. oversized stdin rejected ----
head -c 262145 /dev/zero | tr '\0' 'x' | "$HELPER" install-config >/dev/null 2>&1
if [ $? -ne 0 ]; then ok "oversized stdin rejected"; else bad "oversized stdin rejected"; fi

# ---- 5. provision-account: argv has no password; stdin carries two lines ----
ME="$(id -un)"
printf 'hunter2\nhunter2\n' | "$HELPER" provision-account "$ME" >/dev/null 2>&1
if [ $? -eq 0 ]; then ok "provision-account ok"; else bad "provision-account ok"; fi
argv=$(cat "$SMBPASSWD_ARGV_FILE")
case "$argv" in
  *"-a"*"-s"*"$ME"*) ok "argv: -a -s $ME (no password)" ;;
  *) bad "argv: -a -s $ME (no password): $argv" ;;
esac
case "$argv" in
  *hunter2*) bad "password leaked into argv" ;;
  *) ok "password absent from argv" ;;
esac
len=$(cat "$SMBPASSWD_STDIN_LEN_FILE")
[ "$len" -ge 16 ] && ok "stdin carries the two-line password (len=$len)" || bad "stdin carries two-line password (got $len)"

export STUB_FAIL_ACCOUNT=1
if printf 'x\nx\n' | "$HELPER" provision-account "$ME" >/dev/null 2>&1; then
  bad "provision-account failure surfaces"
else ok "provision-account failure surfaces"; fi
unset STUB_FAIL_ACCOUNT # non-existent Unix account: helper uses real `id` -> no such user
if printf 'x\nx\n' | "$HELPER" provision-account no-such-user-xyz >/dev/null 2>&1; then
  bad "provision-account requires existing Unix account"
else ok "provision-account requires existing Unix account"; fi

# ---- 6. remove-account / list-accounts ----
"$HELPER" remove-account "$ME" >/dev/null 2>&1 && ok "remove-account ok" || bad "remove-account ok"
arg2=$(cat "$SMBPASSWD_ARGV_FILE"); [ "$arg2" = "-x -- $ME" ] && ok "remove-account argv: -x -- $ME" || bad "remove-account argv: $arg2"
"$HELPER" list-accounts | grep -q '^alice$' && ok "list-accounts lists passdb names" || bad "list-accounts lists passdb names"

# ---- 6b. install-packages (multi-distro, idempotent, allowlisted) ----
cat > "$BIN/apt-get" <<'EOF'
#!/bin/sh
echo "$@" > "$APT_ARGV_FILE"
if [ "${STUB_FAIL_APT:-0}" = "1" ]; then echo "apt failure" >&2; exit 1; fi
case " $* " in *install*) printf '#!/bin/sh\nexit 0\n' > "$SMBD_STUB_PATH"; chmod 755 "$SMBD_STUB_PATH";; esac
exit 0
EOF
cat > "$BIN/smbd" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$BIN/apt-get" "$BIN/smbd"
export APT_ARGV_FILE="$BASE/apt.argv"
export SMBD_STUB_PATH="$BIN/smbd"
# Exclude the system's real /usr/sbin/smbd so the install path is exercised.
HELPER_TEST_PATH=$PATH
export PATH="$BIN:/usr/bin:/bin"
unset STUB_FAIL_APT
OUT=$("$HELPER" install-packages 2>&1) && ok "install-packages ok" || bad "install-packages ok"
case "$OUT" in
  *DMPBOX_PACKAGES_PRESENT*) ok "install-packages skips when Samba already present" ;;
  *) bad "install-packages skip: $OUT" ;;
esac
[ ! -f "$APT_ARGV_FILE" ] && ok "present Samba leaves package manager untouched" || bad "present Samba called apt-get"

# Force the install path by hiding the smbd stub.
mv "$BIN/smbd" "$BASE/smbd.hidden"
OUT=$("$HELPER" install-packages 2>&1) && ok "install-packages apt path ok" || bad "install-packages apt path ok: $OUT"
argv=$(cat "$APT_ARGV_FILE" 2>/dev/null || true)
case "$argv" in
  *" update"*|*"-y"*|*"samba"*) ok "install-packages fixed apt argv (no packages from caller)" ;;
  *) bad "install-packages fixed apt argv: $argv" ;;
esac
if "$HELPER" install-packages extra >/dev/null 2>&1; then bad "install-packages rejects positional args"; else ok "install-packages rejects positional args"; fi
rm -f "$BIN/smbd"   # failure paths must not short-circuit on the stub installed above
export STUB_FAIL_APT=1
if "$HELPER" install-packages >/dev/null 2>&1; then bad "install-packages failure surfaces"; else ok "install-packages failure surfaces"; fi
unset STUB_FAIL_APT
mv "$BIN/apt-get" "$BASE/apt-get.hidden"
if "$HELPER" install-packages >/dev/null 2>&1; then bad "install-packages fails when apt-get missing"; else ok "install-packages fails when apt-get missing"; fi
mv "$BASE/apt-get.hidden" "$BIN/apt-get"
mv "$BASE/smbd.hidden" "$BIN/smbd"
export PATH="$HELPER_TEST_PATH"

# ---- 7. remove-config strips include + deletes fragment; absent -> fail ----
"$HELPER" remove-config >/dev/null 2>&1
if [ $? -eq 0 ] && [ ! -f "$CONF" ] && ! grep -q "include = $CONF" "$MAIN"; then
  ok "remove-config strips include and deletes fragment"
else bad "remove-config strips include and deletes fragment"; fi
if "$HELPER" remove-config >/dev/null 2>&1; then bad "remove-config fails when fragment absent"; else ok "remove-config fails when fragment absent"; fi

# ---- 8. backup-config + restore-config: exact rollback (main + fragment) ----
# 8a. no snapshot recorded -> restore fails closed, nothing changed
rm -f "$CONF.dumpbox-pre" "$CONF.dumpbox-pre.absent" "$CONF.dumpbox-main-bak"
cp -p "$MAIN" "$BASE/main.pristine"
if "$HELPER" restore-config >/dev/null 2>&1; then bad "restore fails when no snapshot recorded"; else ok "restore fails when no snapshot recorded"; fi
cmp -s "$MAIN" "$BASE/main.pristine" && ok "failed restore leaves main untouched" || bad "failed restore leaves main untouched"

# 8b. precise pre-deploy snapshot of an existing fragment
printf '[global]\nOLDER=1\n' > "$CONF"
chmod 0640 "$CONF"
cp -p "$CONF" "$BASE/fragment.pristine"
cp -p "$MAIN" "$BASE/main.pristine"
"$HELPER" backup-config > "$BASE/backup.out" 2>&1
grep -q 'DMPBOX_OK_BACKUP_CONFIG' "$BASE/backup.out" && ok "backup-config success marker" || bad "backup-config success marker"
[ -f "$CONF.dumpbox-pre" ] && cmp -s "$CONF.dumpbox-pre" "$BASE/fragment.pristine" && ok "backup-config snapshots fragment exactly" || bad "backup-config snapshots fragment exactly"
SNAP_MAIN=$(sed -n 's/^DMPBOX_MAIN_BACKUP=//p' "$BASE/backup.out" | head -1)
[ -n "$SNAP_MAIN" ] && cmp -s "$SNAP_MAIN" "$BASE/main.pristine" && ok "backup-config snapshots main exactly" || bad "backup-config snapshots main exactly"
# idempotent: a second backup must not overwrite the recorded snapshot
"$HELPER" backup-config > "$BASE/backup2.out" 2>&1
grep -q 'DMPBOX_MAIN_BACKUP_EXISTS=' "$BASE/backup2.out" && ok "backup-config idempotent" || bad "backup-config idempotent"

# 8c. install changes both files; restore returns them byte-for-byte, no service action
printf '[global]\n[NEW]\n' | "$HELPER" install-config >/dev/null 2>&1
! cmp -s "$CONF" "$BASE/fragment.pristine" && ok "install changed fragment (precondition)" || bad "install changed fragment (precondition)"
! cmp -s "$MAIN" "$BASE/main.pristine" && ok "install changed main (precondition)" || bad "install changed main (precondition)"
OUT=$("$HELPER" restore-config 2>&1)
echo "$OUT" | grep -q 'DMPBOX_STATE_RESTORED_EXACT' && ok "restore exact marker" || bad "restore exact marker"
echo "$OUT" | grep -q 'DMPBOX_STATE_RELOADED' && bad "restore must not reload smbd" || ok "restore does not reload smbd"
cmp -s "$CONF" "$BASE/fragment.pristine" && ok "restore returns fragment byte-for-byte" || bad "restore returns fragment byte-for-byte"
cmp -s "$MAIN" "$BASE/main.pristine" && ok "restore returns main byte-for-byte" || bad "restore returns main byte-for-byte"
[ "$(stat -c '%a' "$CONF")" = "640" ] && ok "restore preserves fragment mode" || bad "restore preserves fragment mode"
[ ! -f "$CONF.dumpbox-pre" ] && ok "restore removes fragment snapshot" || bad "restore removes fragment snapshot"
cmp -s "$MAIN" "$BASE/main.pristine" && grep -q 'read only = yes' "$MAIN" && ok "unrelated [Movies] share untouched" || bad "unrelated [Movies] share untouched"

# 8d. no fragment existed before deploy -> restore removes the installed one
rm -f "$CONF" "$CONF.dumpbox-pre" "$CONF.dumpbox-pre.absent" "$CONF.dumpbox-main-bak"
cp -p "$MAIN" "$BASE/main.pristine2"
"$HELPER" backup-config >/dev/null 2>&1
[ -f "$CONF.dumpbox-pre.absent" ] && ok "backup records absent fragment" || bad "backup records absent fragment"
printf '[global]\n[NEW]\n' | "$HELPER" install-config >/dev/null 2>&1
[ -f "$CONF" ] && ok "install created fragment (precondition)" || bad "install created fragment (precondition)"
"$HELPER" restore-config >/dev/null 2>&1
[ ! -f "$CONF" ] && ok "restore removes fragment when none pre-existed" || bad "restore removes fragment when none pre-existed"
cmp -s "$MAIN" "$BASE/main.pristine2" && ok "restore (absent case) returns main exactly" || bad "restore (absent case) returns main exactly"

# 8e. in-app provisioning: install-config records its own rollback snapshot
rm -f "$CONF" "$CONF.dumpbox-pre" "$CONF.dumpbox-pre.absent" "$CONF.dumpbox-main-bak"
cp -p "$MAIN" "$BASE/main.pristine3"
printf '[global]\n[NEW]\n' | "$HELPER" install-config >/dev/null 2>&1
"$HELPER" restore-config >/dev/null 2>&1
cmp -s "$MAIN" "$BASE/main.pristine3" && ok "install-config enables later restore-config" || bad "install-config enables later restore-config"

# 8f. a fresh deployment must NOT reuse a stale snapshot from an earlier deploy
rm -f "$CONF" "$CONF.dumpbox-pre" "$CONF.dumpbox-pre.absent" "$CONF.dumpbox-main-bak"
cp -p "$MAIN" "$BASE/main.pristine4"
"$HELPER" backup-config >/dev/null 2>&1                # snapshot state #1
printf '[global]\n[DEPLOY1]\n' | "$HELPER" install-config >/dev/null 2>&1
cp -p "$CONF" "$BASE/fragment.deploy1"
printf '[global]\nworkgroup = CHANGED\n[Movies]\npath = /tmp/movies\nread only = yes\n' > "$MAIN"   # state #2
cp -p "$MAIN" "$BASE/main.deploy2-pre"   # expected rollback state
"$HELPER" backup-config > "$BASE/fresh.out" 2>&1
grep -q 'DMPBOX_MAIN_BACKUP=' "$BASE/fresh.out" && ok "fresh deployment takes new main snapshot" || bad "fresh deployment takes new main snapshot"
grep -q 'DMPBOX_FRAGMENT_BACKUP=' "$BASE/fresh.out" && ok "fresh deployment takes new fragment snapshot" || bad "fresh deployment takes new fragment snapshot"
printf '[global]\n[DEPLOY2]\n' | "$HELPER" install-config >/dev/null 2>&1
"$HELPER" restore-config >/dev/null 2>&1
cmp -s "$MAIN" "$BASE/main.deploy2-pre" && ok "rollback uses latest pre-deploy state" || bad "rollback uses latest pre-deploy state"
cmp -s "$CONF" "$BASE/fragment.deploy1" && ok "fragment rollback uses latest pre-deploy state" || bad "fragment rollback uses latest pre-deploy state"

# ---- 9. service ops via stubs ----
"$HELPER" reload | grep -q 'DMPBOX_OK_RELOAD' && ok "reload marker" || bad "reload marker"
"$HELPER" start | grep -q 'DMPBOX_OK_SERVICE' && ok "start marker" || bad "start marker"
export STUB_FAIL_SERVICE=1
if "$HELPER" start >/dev/null 2>&1; then bad "start fails when service stays inactive"; else ok "start fails when service stays inactive"; fi
unset STUB_FAIL_SERVICE

# ---- 10. non-root guard (no ALLOW_NONROOT) ----
DUMPBOX_TEST_HELPER_ALLOW_NONROOT='' "$HELPER" install-config < /dev/null >/dev/null 2>&1
DUMPBOX_TEST_HELPER_ALLOW_NONROOT='' "$HELPER" install-packages < /dev/null >/dev/null 2>&1
DUMPBOX_TEST_HELPER_ALLOW_NONROOT='' "$HELPER" remove-account "$ME" >/dev/null 2>&1
# (with the var empty the guard triggers since we are not root)
if "$HELPER" install-config < /dev/null >/dev/null 2>&1; then
  printf 'x' | DUMPBOX_TEST_HELPER_ALLOW_NONROOT='' "$HELPER" install-config >/dev/null 2>&1 \
    && bad "non-root mutating op requires root" || ok "non-root mutating op requires root"
else
  printf 'x' | DUMPBOX_TEST_HELPER_ALLOW_NONROOT='' "$HELPER" install-config >/dev/null 2>&1 \
    && bad "non-root mutating op requires root" || ok "non-root mutating op requires root"
fi

echo "SMB helper sandbox tests passed: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
