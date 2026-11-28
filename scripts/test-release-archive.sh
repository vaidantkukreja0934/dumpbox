#!/usr/bin/env bash
# Verify the complete public source archive and its privacy/integrity gates.
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-release-test.XXXXXX")
trap 'rm -rf -- "$TEST_ROOT"' EXIT

archive="$TEST_ROOT/project.tar.gz"
printf 'keep-me' > "$archive"
if DUMPBOX_RELEASE_OUTPUT="$archive" bash "$ROOT/scripts/build-release.sh" >/dev/null 2>&1; then
  echo 'FAIL release builder overwrote an existing archive' >&2
  exit 1
fi
[[ $(cat "$archive") == keep-me ]]
rm -- "$archive"
DUMPBOX_RELEASE_OUTPUT="$archive" bash "$ROOT/scripts/build-release.sh" >/dev/null
tar -tzf "$archive" > "$TEST_ROOT/contents.txt"

required=(
  backend/server.js README.md CHANGELOG.md LICENSE SECURITY.md CONTRIBUTING.md
  CODE_OF_CONDUCT.md .gitignore .env.example Dockerfile docker-compose.example.yml
  RELEASE-NOTES.md RELEASE-MANIFEST.md docs/INDEX.md
  docs/THIRD-PARTY-NOTICES.md docs/THIRD-PARTY-LICENSE-TEXTS.md
  docs/reference/CLIENT-PROVENANCE.md
  native/src-tauri/src/lib.rs native/transport/src/lib.rs native/MPL-2.0.txt
  scripts/privacy-scan.sh scripts/generate-source-manifest.sh
  scripts/test-privacy-gates.sh scripts/test-source-manifest.sh
  scripts/test-shell-backup-restore.sh
)
for item in "${required[@]}"; do
  grep -Fqx "dumpbox-release/$item" "$TEST_ROOT/contents.txt" || {
    echo "FAIL release archive is missing: $item" >&2
    exit 1
  }
done

if rg -q '(^|/)(node_modules|target|app-dist|dist|coverage|docs/reports|docs/screenshots|data|storage|backups)(/|$)|(^|/)\.env$|\.db(-wal|-shm)?$|\.pre-|\.backup-|\.bak-|\.before-' "$TEST_ROOT/contents.txt"; then
  echo 'FAIL release archive contains runtime or historical artifacts' >&2
  rg -n '(^|/)(node_modules|target|app-dist|dist|coverage|docs/reports|docs/screenshots|data|storage|backups)(/|$)|(^|/)\.env$|\.db(-wal|-shm)?$|\.pre-|\.backup-|\.bak-|\.before-' "$TEST_ROOT/contents.txt" >&2 || true
  exit 1
fi

mkdir "$TEST_ROOT/unpacked"
tar -xzf "$archive" -C "$TEST_ROOT/unpacked"
PUBLIC="$TEST_ROOT/unpacked/dumpbox-release"
bash "$PUBLIC/scripts/privacy-scan.sh" "$PUBLIC"
(
  cd "$PUBLIC"
  sha256sum -c SOURCE-MANIFEST.sha256
  [[ $(cat SOURCE-MANIFEST.digest) == "$(sha256sum SOURCE-MANIFEST.sha256 | awk '{print $1}')" ]]
)

first=$(sha256sum "$archive" | awk '{print $1}')
second="$TEST_ROOT/project-second.tar.gz"
DUMPBOX_RELEASE_OUTPUT="$second" bash "$ROOT/scripts/build-release.sh" >/dev/null
[[ $first == "$(sha256sum "$second" | awk '{print $1}')" ]] || {
  echo 'FAIL source archive is not reproducible' >&2
  exit 1
}
echo 'Release archive tests passed: complete source, all-file privacy scan, checksums and reproducible archive.'
