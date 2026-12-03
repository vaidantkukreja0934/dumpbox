#!/usr/bin/env bash
set -Eeuo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-manifest-test.XXXXXX")
trap 'rm -rf -- "$TROOT"' EXIT
mkdir -p "$TROOT/tree/sub"
printf 'source file\n' > "$TROOT/tree/sub/file.txt"
printf 'first release asset\n' > "$TROOT/tree/dumpbox-server-1.1.0.zip"
git -C "$TROOT/tree" init -q
bash "$ROOT/scripts/generate-source-manifest.sh" "$TROOT/tree" > "$TROOT/generate.log"
(
  cd "$TROOT/tree"
  sha256sum -c SOURCE-MANIFEST.sha256
)
[[ $(cat "$TROOT/tree/SOURCE-MANIFEST.digest") == "$(sha256sum "$TROOT/tree/SOURCE-MANIFEST.sha256" | awk '{print $1}')" ]]
if rg -q '/\.git/' "$TROOT/tree/SOURCE-MANIFEST.sha256"; then
  echo 'FAIL git metadata was included in the source manifest' >&2
  exit 1
fi
if rg -q 'dumpbox-server-1.0.0.zip' "$TROOT/tree/SOURCE-MANIFEST.sha256"; then
  echo 'FAIL release binary was included in the source manifest' >&2
  exit 1
fi
printf 'changed\n' >> "$TROOT/tree/sub/file.txt"
if (cd "$TROOT/tree" && sha256sum -c SOURCE-MANIFEST.sha256 >/dev/null 2>&1); then
  echo 'FAIL source modification was not detected' >&2
  exit 1
fi
echo 'Source manifest regression tests passed.'
