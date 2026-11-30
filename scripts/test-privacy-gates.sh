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

# Practical detectors: private IPs, internal hostnames, both OS user paths and
# secret-bearing filenames. Each case is isolated so one failure cannot mask another.
DET="$TEST_ROOT/detectors"
expect_reject() {
  local name=$1 file=$2 content=$3 dir="$DET/$1"
  mkdir -p "$dir"
  printf '%s\n' "$content" > "$dir/$file"
  if bash "$ROOT/scripts/privacy-scan.sh" "$dir" >/dev/null 2>&1; then
    echo "FAIL privacy scanner missed $name" >&2
    exit 1
  fi
}
home_linux=$(printf '/hom''e/vaidant/.dumpbox')
private_ip=$(printf '192.168.%s.77' 203)
expect_reject private-ip app.conf "server_address=$private_ip"
expect_reject internal-host app.conf "api_base=https://dumpbox-prod.$(printf 'int''ernal')/api"
expect_reject tailscale-host app.conf "api_base=https://dumpbox.$(printf 'ts''.net')"
expect_reject linux-home app.conf "state_dir=$home_linux"
mac_home=$(printf '/Use''rs/Vaidant/.dumpbox')
win_home=$(printf 'C:\\Use''rs\\Vaidant\\.dumpbox')
unc_share=$(printf '\\\\nas-01\\dumpbox\\data')
expect_reject mac-home app.conf "state_dir=$mac_home"
expect_reject windows-home app.conf "state_dir=$win_home"
expect_reject unc-share app.conf "state_dir=$unc_share"
expect_reject env-file .env.production 'DUMPBOX_SESSION_SECRET=not-a-real-secret'
expect_reject totp-secret .totp-secret 'synthetic fixture'
expect_reject private-key id_rsa 'synthetic fixture'

# Documented fixtures and public templates must remain usable.
SAFE="$DET/safe"
mkdir -p "$SAFE/scripts" "$SAFE/frontend/tests"
printf '%s\n' "const fixture = '192.168.1.5';" > "$SAFE/scripts/test-fixture.js"
printf '%s\n' "const hints = ['nas.local'];" > "$SAFE/frontend/tests/network.jsx"
printf '%s\n' '# public configuration template' > "$SAFE/.env.example"
printf '%s\n' 'origin: https://device.tailnet.ts.net' > "$SAFE/docs-config.yml"
bash "$ROOT/scripts/privacy-scan.sh" "$SAFE" >/dev/null 2>&1 || {
  echo 'FAIL privacy scanner rejected documented fixtures or public template' >&2
  exit 1
}

echo 'Privacy gate regression tests passed: hidden, ignored, scanner-script, private-address, internal-host and secret-file matches are rejected.'
