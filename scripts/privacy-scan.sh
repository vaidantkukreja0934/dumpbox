#!/usr/bin/env bash
# Scan every text file, including hidden and Git-ignored files. Optional private
# literal patterns stay outside the public source tree. Compiled release
# binaries are inspected for literal personal markers only, because their
# bundled third-party libraries can contain harmless absolute paths.
set -Eeuo pipefail
ROOT=${1:?usage: privacy-scan.sh TREE}
[[ -d "$ROOT" ]] || { echo "ERROR: scan tree does not exist: $ROOT" >&2; exit 2; }
command -v rg >/dev/null 2>&1 || {
  echo 'ERROR: ripgrep (rg) is required for privacy scanning.' >&2
  exit 2
}

found=0
home_path_re='/hom''e/[A-Za-z0-9_.-]+'

# Compiled packages are not source text: bundled libraries legitimately contain
# absolute paths from third-party libraries. Skip them for the broad path scan;
# check them separately for configured personal markers below.
BINARY_GLOB=('*.AppImage' '*.deb' '*.zip' '*.tar.gz' '*.bin' '*.so' '*.a')
binary_args=()
for pattern in "${BINARY_GLOB[@]}"; do
  binary_args+=(--glob "!$pattern")
done
if rg --text --hidden --no-ignore -l -i -e "$home_path_re" "${binary_args[@]}" "$ROOT"; then
  found=1
fi

if [[ -n ${DUMPBOX_PRIVATE_SCAN_PATTERNS:-} ]]; then
  [[ -f $DUMPBOX_PRIVATE_SCAN_PATTERNS ]] || {
    echo 'ERROR: DUMPBOX_PRIVATE_SCAN_PATTERNS must name a readable pattern file.' >&2
    exit 2
  }
  if rg --text --hidden --no-ignore -l -i -F -f "$DUMPBOX_PRIVATE_SCAN_PATTERNS" "$ROOT"; then
    found=1
  fi
fi

if (( found )); then
  echo 'ERROR: privacy scan found a configured private marker or local home path.' >&2
  exit 1
fi
echo "Privacy scan passed: $ROOT"
