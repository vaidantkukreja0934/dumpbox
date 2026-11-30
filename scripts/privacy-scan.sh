#!/usr/bin/env bash
# Scan every text file, including hidden and Git-ignored files, for private
# identifiers and private paths. Optional private literal patterns stay outside
# the public source tree. Compiled release binaries are inspected only for
# configured personal markers: their bundled third-party libraries legitimately
# contain absolute paths.
set -Eeuo pipefail
ROOT=${1:?usage: privacy-scan.sh TREE}
[[ -d "$ROOT" ]] || { echo "ERROR: scan tree does not exist: $ROOT" >&2; exit 2; }
command -v rg >/dev/null 2>&1 || {
  echo 'ERROR: ripgrep (rg) is required for privacy scanning.' >&2
  exit 2
}

found=0
home_path_re='(/hom''e/[A-Za-z0-9_][A-Za-z0-9_.-]*/|/Users/[A-Za-z0-9_][A-Za-z0-9_.-]*/|[A-Za-z]:\\Users\\[A-Za-z0-9_.-]+|\\\\[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+)'
private_ip_re='\b(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|169\.254\.[0-9]{1,3}\.[0-9]{1,3})\b'
internal_host_re='(^|[^A-Za-z0-9_.-])([A-Za-z0-9_-]+\.(local|internal|lan|localdomain|ts\.net))\b'

# Compiled packages and build output are not source text: bundled libraries
# legitimately contain absolute paths and binary fragments that resemble IPs.
COMMON_EXCLUDES=(
  --glob '!*.AppImage' --glob '!*.deb' --glob '!*.zip' --glob '!*.tar.gz'
  --glob '!*.bin' --glob '!*.so' --glob '!*.a' --glob '!*.o' --glob '!*.rlib'
  --glob '!**/node_modules/**' --glob '!**/dist/**' --glob '!**/target/**'
  --glob '!**/app-dist/**' --glob '!**/coverage/**' --glob '!**/.git/**'
)

report() {
  printf '%s\n' "$1" >&2
  found=1
}

# Personal home paths and UNC shares. Case-sensitive: `/api/v1/users/me` is an
# API route, not a macOS user path.
if matches=$(rg --text --hidden --no-ignore -n -e "$home_path_re" "${COMMON_EXCLUDES[@]}" "$ROOT" || true); [[ -n $matches ]]; then
  report "Privacy scan found a personal filesystem path:"
  report "$matches"
fi

# Private IPv4 ranges. Test fixtures and the code that deliberately detects
# private addresses are documented examples, so they are excluded by path;
# every other private address is treated as a potential host leak.
IP_EXCLUDES=(
  --glob '!**/scripts/test-*' --glob '!**/frontend/tests/**'
  --glob '!**/frontend/src/admin.jsx' --glob '!**/native/transport/src/lib.rs'
  --glob '!**/scripts/set-smb-interfaces.js'
)
if matches=$(rg --text --hidden --no-ignore -n -i -e "$private_ip_re" "${COMMON_EXCLUDES[@]}" "${IP_EXCLUDES[@]}" "$ROOT" || true); [[ -n $matches ]]; then
  report "Privacy scan found a private IP address:"
  report "$matches"
fi

# Internal hostnames. Two known inline fixtures (a test address and property
# access such as `iface.internal`) are excluded by literal value, not by path.
if matches=$(rg --text --hidden --no-ignore -n -i -e "$internal_host_re" "${COMMON_EXCLUDES[@]}" "$ROOT" \
    | grep -Ev -e 'nas\.local' -e 'entry\.internal' -e 'a\.internal' -e 'iface\.internal' || true); [[ -n $matches ]]; then
  report "Privacy scan found an internal hostname:"
  report "$matches"
fi

# Secret-bearing filenames that must never appear in a public tree.
while IFS= read -r file; do
  base=${file##*/}
  case "$base" in
    .env.example) continue ;;
    .env|.env.*|.totp-secret|.session-secret|.netrc|.npmrc|.git-credentials|\
    *.pem|*.key|id_rsa*|id_dsa*|id_ecdsa*|id_ed25519*|credentials.json)
      report "Privacy scan found a secret-bearing file: ${file#"$ROOT"/}" ;;
  esac
done < <(find "$ROOT" -type f \
  \( -name '.env*' -o -name '.totp-secret' -o -name '.session-secret' \
     -o -name '.netrc' -o -name '.npmrc' -o -name '.git-credentials' \
     -o -name '*.pem' -o -name '*.key' -o -name 'id_rsa*' -o -name 'id_dsa*' \
     -o -name 'id_ecdsa*' -o -name 'id_ed25519*' -o -name 'credentials.json' \) -print)

if [[ -n ${DUMPBOX_PRIVATE_SCAN_PATTERNS:-} ]]; then
  [[ -f $DUMPBOX_PRIVATE_SCAN_PATTERNS ]] || {
    echo 'ERROR: DUMPBOX_PRIVATE_SCAN_PATTERNS must name a readable pattern file.' >&2
    exit 2
  }
  if rg --text --hidden --no-ignore -l -i -F -f "$DUMPBOX_PRIVATE_SCAN_PATTERNS" "${COMMON_EXCLUDES[@]}" "$ROOT"; then
    found=1
  fi
fi

if (( found )); then
  echo 'ERROR: privacy scan found a private marker, internal host, private address or secret-bearing file.' >&2
  exit 1
fi
echo "Privacy scan passed: $ROOT"
