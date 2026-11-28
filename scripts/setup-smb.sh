#!/usr/bin/env bash
# DumpBox SMB production setup entry point.
#
# Wires together the already-tested privileged pieces into one root command:
#   install  - install helper, ensure Samba packages, generate/deploy config,
#              enable optional Tailscale redirect, verify the result.
#   disable  - remove the redirect/unit and restore the pre-DumpBox Samba
#              configuration (never deletes user data or other shares).
#   verify   - report the current SMB readiness without changing anything.
#
# No distribution, username, home directory, interface name or IP address is
# hardcoded. All paths derive from this repository or standard Linux locations.
set -Eeuo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "ABORT: run as root: sudo bash scripts/setup-smb.sh [install|disable|verify]" >&2
  exit 1
fi

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
HELPER=${DUMPBOX_SMB_HELPER_PATH:-/usr/local/libexec/dumpbox/smb-helper}
HELPER_INSTALLER="$REPO/scripts/install-smb-helper.sh"
REDIRECT="$REPO/scripts/apply-tailscale-smb-redirect.sh"
APPLY="$REPO/scripts/prod-smb-apply.js"
NODE_BIN=${DUMPBOX_NODE_BIN:-$(command -v node || true)}
UNIT_DIR=${DUMPBOX_TEST_TAILSCALE_UNIT_DIR:-/etc/systemd/system}
UNIT="$UNIT_DIR/dumpbox-smb-redirect.service"
MAIN=/etc/samba/smb.conf

MODE=${1:-install}
case "$MODE" in
  install|disable|verify) ;;
  -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
  *) echo "Usage: $0 [install|disable|verify]" >&2; exit 2 ;;
esac

fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "SETUP_SMB: $*"; }

[ -x "$HELPER_INSTALLER" ] || [ -f "$HELPER_INSTALLER" ] || fail "missing helper installer: $HELPER_INSTALLER"
[ -f "$APPLY" ] || fail "missing Samba config generator: $APPLY"

verify_smbd() {
  command -v testparm >/dev/null 2>&1 || fail "testparm missing (install Samba packages first)"
  testparm -s "$MAIN" >/dev/null 2>&1 || fail "Samba configuration failed testparm validation"
  if command -v systemctl >/dev/null 2>&1; then
    STATE=$(systemctl is-active smbd 2>/dev/null || true)
    [ "$STATE" = active ] || fail "smbd is not active (state: ${STATE:-unknown})"
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -Eq ':(445|139)\b' || fail "no SMB listener on 445/139"
  fi
  note "Samba active and configuration valid"
}

install_smb() {
  note "installing/upgrading privileged helper"
  bash "$HELPER_INSTALLER" install || fail "helper installation failed"
  [ -x "$HELPER" ] || fail "helper not executable: $HELPER"

  if [ "${DUMPBOX_SKIP_PACKAGES:-0}" != 1 ]; then
    note "ensuring Samba packages are present"
    "$HELPER" install-packages | sed 's/^/  /' || fail "Samba package installation failed"
  fi

  [ -n "$NODE_BIN" ] || fail "node not found; DumpBox requires Node 20.19+ or 22.12+"
  note "generating and applying DumpBox Samba configuration"
  "$NODE_BIN" "$APPLY" --from-db --apply || fail "Samba configuration deployment failed"

  if [ "${DUMPBOX_SKIP_TAILSCALE:-0}" != 1 ] && [ -x "$REDIRECT" ] && command -v tailscale >/dev/null 2>&1; then
    if TS_IP=$(tailscale ip -4 2>/dev/null | head -1) && [ -n "$TS_IP" ]; then
      note "Tailscale detected; applying optional SMB redirect"
      bash "$REDIRECT" add || fail "Tailscale SMB redirect failed"
      if [ "${DUMPBOX_SKIP_TAILSCALE_UNIT:-0}" != 1 ] && command -v systemctl >/dev/null 2>&1; then
        mkdir -p "$UNIT_DIR"
        UNIT_TMP="$UNIT.tmp-$$"
        cat >"$UNIT_TMP" <<UNIT
[Unit]
Description=DumpBox Tailscale SMB redirect
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$REDIRECT add
ExecStop=$REDIRECT remove

[Install]
WantedBy=multi-user.target
UNIT
        chmod 0644 "$UNIT_TMP"
        if [ -f "$UNIT" ] && cmp -s "$UNIT_TMP" "$UNIT"; then
          rm -f "$UNIT_TMP"
          note "Tailscale redirect unit already current"
        else
          mv -f "$UNIT_TMP" "$UNIT"
          systemctl daemon-reload || fail "systemctl daemon-reload failed"
        fi
        systemctl enable --now dumpbox-smb-redirect.service || fail "could not enable Tailscale redirect unit"
      fi
    else
      note "Tailscale installed but not connected; LAN-only setup (redirect skipped)"
    fi
  else
    note "Tailscale not available; LAN-only setup"
  fi

  verify_smbd
  note "SETUP_SMB_OK install complete"
}

disable_smb() {
  if [ -f "$UNIT" ]; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now dumpbox-smb-redirect.service >/dev/null 2>&1 || true
      systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    rm -f "$UNIT"
    note "Tailscale redirect unit removed"
  fi
  if [ "${DUMPBOX_SKIP_TAILSCALE:-0}" != 1 ] && [ -x "$REDIRECT" ]; then
    bash "$REDIRECT" remove 2>/dev/null || true
    note "Tailscale redirect rules removed (if present)"
  fi
  if [ -x "$HELPER" ]; then
    "$HELPER" restore-config || fail "Samba configuration restore failed; see helper output"
    "$HELPER" reload >/dev/null 2>&1 || note "smbd reload skipped (service may be stopped)"
    note "pre-DumpBox Samba configuration restored"
  else
    note "helper not installed; no configuration restore attempted"
  fi
  note "SETUP_SMB_OK disable complete"
}

case "$MODE" in
  install) install_smb ;;
  disable) disable_smb ;;
  verify)
    if [ -x "$HELPER" ]; then
      "$HELPER" verify-self
    else
      note "helper not installed"
    fi
    verify_smbd
    note "SETUP_SMB_OK verify complete"
    ;;
esac
