#!/usr/bin/env bash
# Confirm hidden/ignored files and scanner scripts are included in privacy scans.
set -Eeuo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
command -v rg >/dev/null 2>&1 || {
  echo 'ERROR: ripgrep (rg) is required for privacy-gate checks.' >&2
  exit 2
}
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-privacy-test.XXXXXX")
trap 'rm -rf -- "$TEST_ROOT"' EXIT

marker=$(printf '%s%s' 'DUMPBOX_PRIVACY_TEST_' 'MARKER_7D3F91A2')
printf '%s\n' "$marker" > "$TEST_ROOT/private-patterns"
chmod 600 "$TEST_ROOT/private-patterns"

# An ignored hidden match must be visible to the shared all-files scanner.
mkdir -p "$TEST_ROOT/hidden/a"
printf 'a\n' > "$TEST_ROOT/hidden/.gitignore"
printf '%s\n' "$marker" > "$TEST_ROOT/hidden/a/.ignored-secret"
if (cd "$TEST_ROOT/hidden" && rg -l -F "$marker" . >/dev/null 2>&1); then
  echo 'FAIL plain rg unexpectedly found a hidden ignored file' >&2
  exit 1
fi
if DUMPBOX_PRIVATE_SCAN_PATTERNS="$TEST_ROOT/private-patterns" bash "$ROOT/scripts/privacy-scan.sh" "$TEST_ROOT/hidden" >/dev/null 2>&1; then
  echo 'FAIL all-files scanner missed a hidden ignored file' >&2
  exit 1
fi

# A scanner script is not exempt from scanning.
mkdir -p "$TEST_ROOT/self/scripts"
printf '%s\n' "$marker" > "$TEST_ROOT/self/scripts/build-release.sh"
if DUMPBOX_PRIVATE_SCAN_PATTERNS="$TEST_ROOT/private-patterns" bash "$ROOT/scripts/privacy-scan.sh" "$TEST_ROOT/self" >/dev/null 2>&1; then
  echo 'FAIL scanner skipped a release script' >&2
  exit 1
fi

# Exercise the public source builder using a minimal disposable project tree.
SRC="$TEST_ROOT/source"
mkdir -p "$SRC"
for dir in backend frontend/src scripts tools deploy docs assets .github native; do
  mkdir -p "$SRC/$dir"
done
for file in README.md LICENSE CHANGELOG.md CONTRIBUTING.md CODE_OF_CONDUCT.md SECURITY.md \
  .gitignore .gitleaks.toml .env.example .dockerignore Dockerfile \
  docker-compose.example.yml install.sh package.json package-lock.json \
  RELEASE-NOTES.md RELEASE-MANIFEST.md; do
  : > "$SRC/$file"
done
cp "$ROOT/scripts/privacy-scan.sh" "$SRC/scripts/"
cp "$ROOT/scripts/generate-source-manifest.sh" "$SRC/scripts/"
printf 'synthetic ignored fixture\n' > "$SRC/.gitignore"
printf 'a\n' >> "$SRC/.gitignore"
printf '%s\n' "$marker" > "$SRC/frontend/src/.ignored-secret"
if DUMPBOX_SOURCE_ROOT="$SRC" DUMPBOX_PRIVATE_SCAN_PATTERNS="$TEST_ROOT/private-patterns" \
  bash "$SRC/scripts/build-public-source.sh" "$TEST_ROOT/public-source" >/dev/null 2>&1; then
  echo 'FAIL public source builder accepted a hidden ignored privacy match' >&2
  exit 1
fi

echo 'Privacy gate regression tests passed: hidden, ignored and scanner-script matches are rejected.'
