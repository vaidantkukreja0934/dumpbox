#!/usr/bin/env bash
# DumpBox SMB root diagnostics — STRICTLY READ-ONLY.
# Run as:  sudo bash ${DUMPBOX_REPO:-/srv/dumpbox}/scripts/diag-smb-root-readonly.sh
# It never changes configuration, never restarts services, never touches
# passwords, and only writes a report file readable by your user.
set -u

OUT="$(mktemp /tmp/dumpbox-smb-diag-XXXXXX.log)"
# Keep the report root-owned while collecting diagnostics.

h() { printf '\n===== %s =====\n' "$1" >> "$OUT"; }

h "date"; date -Is >> "$OUT"
h "samba version"; samba --version >> "$OUT" 2>&1

h "live dumpbox.conf (/etc/samba/smb.conf.d/dumpbox.conf)"
cat /etc/samba/smb.conf.d/dumpbox.conf >> "$OUT" 2>&1

h "main smb.conf includes section"
grep -n "include" /etc/samba/smb.conf >> "$OUT" 2>&1

h "testparm -s (effective config)"
testparm -s >> "$OUT" 2>&1

h "pdbedit -L -v (accounts + metadata, no hashes)"
pdbedit -L -v >> "$OUT" 2>&1

h "pdbedit -L"
pdbedit -L >> "$OUT" 2>&1

h "smbstatus -b (sessions)"
smbstatus -b >> "$OUT" 2>&1

h "smbstatus -S (shares)"
smbstatus -S >> "$OUT" 2>&1

h "smbstatus -p"
smbstatus -p >> "$OUT" 2>&1

h "ss listeners 139/445/2445"
ss -tlnp | grep -E ':(139|445|2445)\b' >> "$OUT" 2>&1

h "iptables-save (DNAT/OUTPUT/PREROUTING)"
iptables-save >> "$OUT" 2>&1

h "nft ruleset"
nft list ruleset >> "$OUT" 2>&1

h "journalctl smbd since Nov 17"
journalctl -u smbd --since "2026-11-17 00:00:00" --no-pager >> "$OUT" 2>&1

h "journalctl samba/smbd pam sessions Nov 17+"
journalctl --since "2026-11-17 00:00:00" --no-pager | grep -E "smbd|pam_unix.samba" | tail -300 >> "$OUT" 2>&1

h "samba log dir listing"
ls -la /var/log/samba/ >> "$OUT" 2>&1

h "log.<ipad-ip> (iPad peer)"
cat "/var/log/samba/log.<ipad-ip>" >> "$OUT" 2>&1

h "log.smbd tail"
tail -100 /var/log/samba/log.smbd >> "$OUT" 2>&1

chmod 644 "$OUT"
chown "$(id -un):$(id -gn)" "$OUT"
printf 'Diagnostics written to: %s\n' "$OUT"
