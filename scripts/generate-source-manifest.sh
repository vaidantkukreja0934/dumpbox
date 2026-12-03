#!/usr/bin/env bash
# Create a non-circular SHA-256 manifest for public source files.
set -Eeuo pipefail
ROOT=${1:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)}
ROOT=$(cd -- "$ROOT" && pwd)
MANIFEST="$ROOT/SOURCE-MANIFEST.sha256"
DIGEST="$ROOT/SOURCE-MANIFEST.digest"

tmp=$(mktemp "${TMPDIR:-/tmp}/dumpbox-source-manifest.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
(
  cd -- "$ROOT"
  find . -type f \
    ! -path './.git/*' \
    ! -path '*/.git/*' \
    ! -path './SOURCE-MANIFEST.sha256' \
    ! -path './SOURCE-MANIFEST.digest' \
    ! -path './SHA256SUMS' \
    ! -path './dumpbox-server-1.1.0.zip' \
    ! -path './dumpbox-client_1.1.0_amd64.deb' \
    ! -path './release/*' \
    ! -path '*/node_modules/*' \
    ! -path '*/dist/*' \
    ! -path '*/app-dist/*' \
    ! -path '*/target/*' -print0 | sort -z | xargs -0 -r sha256sum
) > "$tmp"
mv -- "$tmp" "$MANIFEST"
trap - EXIT
sha256sum "$MANIFEST" | awk '{print $1}' > "$DIGEST"
chmod 0644 -- "$MANIFEST" "$DIGEST"
(
  cd -- "$ROOT"
  sha256sum -c SOURCE-MANIFEST.sha256
)
actual=$(sha256sum "$MANIFEST" | awk '{print $1}')
expected=$(cat "$DIGEST")
[[ $actual == "$expected" ]] || { echo 'ERROR: source manifest digest mismatch.' >&2; exit 1; }
echo "Source manifest verified: $actual"
