#!/usr/bin/env bash
# Restore the host-level Tailscale IPv4 -> LAN SMB redirect.
#
# Samba 4.19 cannot bind to Tailscale's point-to-point interface (no
# IFF_BROADCAST/IFF_LOOPBACK), so smbd listens on loopback + physical LAN only.
# The supported path is a precise destination NAT for the Tailscale IPv4
# address to an existing LAN listener. These rules are kernel-resident and
# vanish on reboot; run this script after a reboot (or from a boot unit if the
# operator has installed one).
#
# No personal network values are hardcoded: the Tailscale IPv4 comes from the
# running Tailscale client and the LAN listener comes from the DumpBox fragment.
set -Eeuo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "ABORT: run as root: pkexec bash scripts/apply-tailscale-smb-redirect.sh" >&2
  exit 1
fi

MODES=(add)
case "${1:-}" in
  add) ;;
  remove) MODES=(remove) ;;
  "") ;;
  *) echo "Usage: $0 [add|remove]" >&2; exit 2 ;;
esac

command -v iptables >/dev/null || { echo "ABORT: iptables not found" >&2; exit 1; }
TAILSCALE_IPV4=${DUMPBOX_TAILSCALE_IPV4:-}
if [ -z "$TAILSCALE_IPV4" ] && [ "${MODES[0]}" = add ] && command -v tailscale >/dev/null 2>&1; then
  # At boot tailscale0 may still be coming up; wait a bounded amount of time.
  WAIT_SECONDS=${DUMPBOX_TAILSCALE_WAIT_SECONDS:-30}
  case "$WAIT_SECONDS" in
    ''|*[!0-9]*) WAIT_SECONDS=30 ;;
  esac
  ELAPSED=0
  while [ -z "$TAILSCALE_IPV4" ] && [ "$ELAPSED" -lt "$WAIT_SECONDS" ]; do
    TAILSCALE_IPV4=$(tailscale ip -4 2>/dev/null | head -1 || true)
    [ -n "$TAILSCALE_IPV4" ] && break
    sleep 2
    ELAPSED=$((ELAPSED + 2))
  done
fi
if [ -z "$TAILSCALE_IPV4" ]; then
  echo "ABORT: could not detect Tailscale IPv4; set DUMPBOX_TAILSCALE_IPV4 explicitly" >&2
  exit 1
fi
TARGET=${DUMPBOX_SMB_REDIRECT_TARGET:-}
if [ -z "$TARGET" ]; then
  # Prefer the LAN address already present in the DumpBox Samba fragment.
  FRAGMENT=/etc/samba/smb.conf.d/dumpbox.conf
  [ -f "$FRAGMENT" ] || { echo "ABORT: $FRAGMENT missing; set DUMPBOX_SMB_REDIRECT_TARGET" >&2; exit 1; }
  TARGET=$(awk -F= '/^[[:space:]]*interfaces[[:space:]]*=/ {
    n=split($2, a, /[[:space:]]+/);
    for (i=1; i<=n; i++) if (a[i] ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ &&
                             a[i] != "127.0.0.1" && a[i] != "0.0.0.0") { print a[i]; exit }
  }' "$FRAGMENT")
fi
[ -n "$TARGET" ] || { echo "ABORT: could not determine LAN listener; set DUMPBOX_SMB_REDIRECT_TARGET" >&2; exit 1; }

for PORT in 445 139; do
  for CHAIN in PREROUTING OUTPUT; do
    RULE=(-t nat -d "$TAILSCALE_IPV4" -p tcp --dport "$PORT" -j DNAT --to-destination "$TARGET:$PORT")
    if [ "${MODES[0]}" = remove ]; then
      iptables -C "$CHAIN" "${RULE[@]}" 2>/dev/null && iptables -D "$CHAIN" "${RULE[@]}" \
        && echo "removed $CHAIN $TAILSCALE_IPV4:$PORT -> $TARGET:$PORT" || true
    else
      iptables -C "$CHAIN" "${RULE[@]}" 2>/dev/null || iptables -A "$CHAIN" "${RULE[@]}"
      echo "active $CHAIN $TAILSCALE_IPV4:$PORT -> $TARGET:$PORT"
    fi
  done
done
echo "REDIRECT_SMB_OK tailscale=$TAILSCALE_IPV4 target=$TARGET mode=${MODES[0]}"
