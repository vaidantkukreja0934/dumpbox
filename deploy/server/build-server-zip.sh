#!/bin/sh
# Assemble the GitHub-releasable dumpbox server ZIP from the canonical source.
# Output stays under release/; nothing is published or copied to external media.
set -eu
ROOT=${DUMPBOX_SOURCE_ROOT:-$(CDPATH="" cd -- "$(dirname -- "$0")/../.." && pwd)}
VERSION=${DUMPBOX_VERSION:-1.0.0}
RELEASE_DIR=${DUMPBOX_RELEASE_DIR:-$ROOT/release}
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/dumpbox-server-stage.XXXXXX")
ZIP="$RELEASE_DIR/dumpbox-server-$VERSION.zip"
SUMS="$RELEASE_DIR/SHA256SUMS"
cleanup() { rm -rf -- "$STAGE"; }
trap cleanup EXIT

[ ! -e "$ZIP" ] || { echo "ERROR: refusing to overwrite existing ZIP: $ZIP" >&2; exit 1; }
[ ! -e "$SUMS" ] || { echo "ERROR: refusing to overwrite existing checksum manifest: $SUMS" >&2; exit 1; }
mkdir -p -- "$RELEASE_DIR"

# Copy only explicit source paths: hidden editor snapshots, backup files and
# development leftovers must never enter a distributable bundle.
copy_tree() {
  src=$1 dest=$2
  mkdir -p -- "$dest"
  (
    cd -- "$src"
    find . -type f \
      ! -path '*/node_modules/*' ! -path '*/dist/*' ! -path '*/target/*' \
      ! -name '.env' ! -name '*.sha256' ! -name 'dumpbox.db*' \
      ! -name '.pre-*' ! -name '*.bak' ! -name '*.bak-*' \
      ! -name '*.backup' ! -name '*.backup-*' ! -name '*.before-*' \
      ! -name '*~' ! -name '*.orig' ! -name '*.swp' ! -name '*.tmp.js' \
      -print0 | cpio -0 -pdm --quiet "$dest"
  )
}
copy_tree "$ROOT/backend/" "$STAGE/backend/"
copy_tree "$ROOT/frontend/" "$STAGE/frontend/"

mkdir -p "$STAGE/scripts" "$STAGE/tools"
cp -p -- "$ROOT/scripts/mark-fresh-install.js" "$STAGE/scripts/"
cp -p -- "$ROOT/tools/docker-entrypoint.sh" "$ROOT/tools/npm-ci-with-retry.sh" "$STAGE/tools/"
for f in package.json package-lock.json Dockerfile .dockerignore .env.example README.md CHANGELOG.md LICENSE; do
  cp -p -- "$ROOT/$f" "$STAGE/"
done
# MPL text for unmodified Rust crates, shipped alongside the project licence.
[ -f "$ROOT/native/MPL-2.0.txt" ] || {
  echo "ERROR: required native/MPL-2.0.txt is missing from source" >&2
  exit 1
}
mkdir -p "$STAGE/native"
cp -p -- "$ROOT/native/MPL-2.0.txt" "$STAGE/native/MPL-2.0.txt"
[ -f "$STAGE/native/MPL-2.0.txt" ] || {
  echo "ERROR: required native/MPL-2.0.txt is missing from server bundle staging" >&2
  exit 1
}
mkdir -p "$STAGE/docs"
if [ -f "$ROOT/docs/SERVER-DISTRIBUTION.md" ]; then
  cp -p -- "$ROOT/docs/SERVER-DISTRIBUTION.md" "$STAGE/docs/"
fi
for f in THIRD-PARTY-NOTICES.md THIRD-PARTY-LICENSE-TEXTS.md; do
  [ ! -f "$ROOT/docs/$f" ] || cp -p -- "$ROOT/docs/$f" "$STAGE/docs/"
done
copy_tree "$ROOT/deploy/server/" "$STAGE/deploy-server/"

# Move installer scripts to the ZIP root so users run `./install.sh` immediately.
for f in install.sh status.sh doctor.sh backup.sh restore.sh upgrade.sh uninstall.sh docker-compose.yml README.md; do
  [ ! -f "$STAGE/deploy-server/$f" ] || mv -- "$STAGE/deploy-server/$f" "$STAGE/$f"
done
rm -rf -- "$STAGE/deploy-server"

# Fail closed: no hidden/backup/editor/report artefacts and no personal data.
if find "$STAGE" -type f \( -name '.pre-*' -o -name '*.bak' -o -name '*.bak-*' \
    -o -name '*.backup' -o -name '*.backup-*' -o -name '*.before-*' \
    -o -name '*~' -o -name '*.orig' -o -name '*.swp' \) -print -quit | grep -q .; then
  echo "ERROR: forbidden snapshot/backup file in server ZIP staging" >&2
  find "$STAGE" -type f \( -name '.pre-*' -o -name '*.bak-*' -o -name '*.backup-*' \) -print >&2
  exit 1
fi
bash "$ROOT/scripts/privacy-scan.sh" "$STAGE"

sumlist=$(mktemp "${TMPDIR:-/tmp}/dumpbox-sums.XXXXXX")
(cd "$STAGE" && find . -type f ! -name SHA256SUMS -print0 | sort -z > "$sumlist" && xargs -0 sha256sum < "$sumlist" > SHA256SUMS)
rm -f "$sumlist"
(cd "$STAGE" && zip -q -r "$ZIP" .)
# Do not clobber the combined release checksum manifest: it is generated at
# release freeze time and covers the server ZIP plus both client packages.

echo "Staging: temporary isolated directory"
echo "ZIP: $ZIP"
echo "ZIP SHA-256 appears in the combined $RELEASE_DIR/SHA256SUMS at release freeze time"
echo "Verify before distributing: unzip -t '$ZIP' && (cd '$RELEASE_DIR' && sha256sum -c SHA256SUMS)"
