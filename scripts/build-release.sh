#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${DUMPBOX_RELEASE_OUTPUT:-$ROOT/dumpbox-project.tar.gz}"
if [[ -e "$OUT" || -L "$OUT" ]]; then
  echo "ERROR: Refusing to overwrite existing release archive: $OUT" >&2
  exit 1
fi
STAGE="$(mktemp -d)"
ARCHIVE_TMP=""
ARCHIVE_LIST=""
cleanup() {
  rm -rf -- "$STAGE"
  [[ -z "$ARCHIVE_TMP" ]] || rm -f -- "$ARCHIVE_TMP"
  [[ -z "$ARCHIVE_LIST" ]] || rm -f -- "$ARCHIVE_LIST"
}
trap cleanup EXIT

RELEASE_ITEMS=(backend frontend scripts package.json package-lock.json LICENSE install.sh README.md CHANGELOG.md CONTRIBUTING.md CODE_OF_CONDUCT.md SECURITY.md .gitignore .gitleaks.toml .env.example Dockerfile .dockerignore docker-compose.example.yml tools deploy docs assets native RELEASE-NOTES.md RELEASE-MANIFEST.md)
for item in "${RELEASE_ITEMS[@]}"; do
  if [[ ! -e "$ROOT/$item" ]]; then
    echo "ERROR: Required release item is missing: $item" >&2
    exit 1
  fi
done

mkdir -p "$STAGE/dumpbox-release"
for item in "${RELEASE_ITEMS[@]}"; do
  if [[ "$item" == native ]]; then
    tar -C "$ROOT" \
      --exclude='native/src-tauri/target' \
      --exclude='native/src-tauri/app-dist' \
      --exclude='native/node_modules' \
      --exclude='native/.git' -cf - native | tar -C "$STAGE/dumpbox-release" -xf -
  else
    cp -a "$ROOT/$item" "$STAGE/dumpbox-release/"
  fi
done

# Internal reports and screenshots can contain installation paths, operational
# history or private development data. Neither belongs in a public archive.
rm -rf -- "$STAGE/dumpbox-release/docs/reports" "$STAGE/dumpbox-release/docs/screenshots"
# Host-specific diagnostic scripts carry absolute install paths.
rm -f -- "$STAGE/dumpbox-release/scripts/diag-smb-root-readonly.sh"
# Keep release-safety regressions with the project source. Other application
# fixtures remain internal until individually reviewed.
find "$STAGE/dumpbox-release/scripts" -type f -name 'test-*' \
  ! -name 'test-privacy-gates.sh' \
  ! -name 'test-source-manifest.sh' \
  ! -name 'test-shell-backup-restore.sh' -delete
find "$STAGE/dumpbox-release/scripts" -type f \( -name 'dbg-*' -o -name '*.tmp.js' \) -delete
# Internal audit documents are not part of the public source archive.
rm -f -- "$STAGE/dumpbox-release/docs/PRIVACY-SCAN.md" \
        "$STAGE/dumpbox-release/docs/LICENSE-AUDIT.md"
rm -f -- "$STAGE/dumpbox-release/docs/DUMPBOX-BACKUP-RECOVERY-GUIDE.md" \
        "$STAGE/dumpbox-release/docs/NATIVE-APPLICATION-ARCHITECTURE.md" \
        "$STAGE/dumpbox-release/docs/NATIVE-APPLICATION-PHASE-2.md" \
        "$STAGE/dumpbox-release/docs/NATIVE-APPLICATION-PHASE-3.md" \
        "$STAGE/dumpbox-release/docs/NATIVE-LINUX-COMPLETION-MATRIX.md" \
        "$STAGE/dumpbox-release/docs/NATIVE-LINUX-MANUAL-ACCEPTANCE.md" \
        "$STAGE/dumpbox-release/docs/DUMPBOX-NATIVE-CLIENT-PACKAGING-REFRESH.md" \
        "$STAGE/dumpbox-release/docs/DUMPBOX-USER-ACCEPTANCE-TESTING.md" \
        "$STAGE/dumpbox-release/docs/ANDROID-HANDOFF.md" \
        "$STAGE/dumpbox-release/docs/PLATFORM-COMPATIBILITY-MATRIX.md" \
        "$STAGE/dumpbox-release/docs/MODULES.md"
# Exclude historical backup artifacts from the staged copy only.
find "$STAGE/dumpbox-release" -type f \
  \( -name '*.before-*' -o -name '*.backup-*' -o -name '*.bak-*' -o -name '*.bak' -o -name '*.backup' -o -name '*.before' -o -name '*.old' \) -delete
find "$STAGE/dumpbox-release/frontend/src" -depth \
  \( -name '.pre-*' -o -name '.share-*-backup-*' \) -exec rm -rf -- {} + 2>/dev/null || true

find "$STAGE/dumpbox-release" -type d \
  \( -name node_modules -o -name .git -o -name dist -o -name app-dist -o -name coverage -o -name target \) -prune -exec rm -rf -- {} +
# Symlinks are copied by cp -a and are not matched by -type d above.
find "$STAGE/dumpbox-release" -type l \
  \( -name node_modules -o -name .git -o -name dist -o -name app-dist -o -name coverage -o -name target \) -delete
find "$STAGE/dumpbox-release" -type f \
  \( -name '*.log' -o -name '*.db' -o -name '*.db-wal' -o -name '*.db-shm' -o -name '.session-secret' -o -name '.totp-secret' -o -name '.env' -o -name '.env.*' \
     -o -name '.git-credentials' -o -name '.netrc' -o -name '.npmrc' -o -name '*.pem' -o -name '*.key' \
     -o -name 'id_rsa*' -o -name 'id_dsa*' -o -name 'id_ecdsa*' -o -name 'id_ed25519*' -o -name 'credentials.json' \) \
  ! -name '.env.example' -delete

# Scan every staged file, including scanner and release scripts.
STAGED_ROOT="$STAGE/dumpbox-release"
bash "$STAGED_ROOT/scripts/privacy-scan.sh" "$STAGED_ROOT"
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "ERROR: gitleaks is required for the release secret scan" >&2
  exit 1
fi
gitleaks detect --no-git --source "$STAGED_ROOT" --config "$STAGED_ROOT/.gitleaks.toml" --redact
bash "$STAGED_ROOT/scripts/generate-source-manifest.sh" "$STAGED_ROOT"

mkdir -p "$(dirname -- "$OUT")"
ARCHIVE_TMP="$(mktemp "$(dirname -- "$OUT")/.dumpbox-release.XXXXXX")"
# Deterministic archive: fixed metadata, sorted entries, gzip without filename/mtime.
tar --sort=name --mtime='UTC 2020-01-01' --owner=0 --group=0 --numeric-owner \
  --use-compress-program='gzip -n' -cf "$ARCHIVE_TMP" -C "$STAGE" dumpbox-release

# Verify the archive itself, not just the staging rules.
ARCHIVE_LIST="$(mktemp "${TMPDIR:-/tmp}/dumpbox-archive-list.XXXXXX")"
tar -tzf "$ARCHIVE_TMP" > "$ARCHIVE_LIST"
if rg -i '(^|/)(docs/reports|docs/screenshots|backups|node_modules|data|storage|local-files)(/|$)|(^|/)(dbg-|\.env$|\.bak-|\.before-|\.old$)' "$ARCHIVE_LIST" >/dev/null; then
  echo "ERROR: Release archive contains internal-only entries" >&2
  rg -i '(^|/)(docs/reports|docs/screenshots|backups|node_modules|data|storage|local-files)(/|$)|(^|/)(dbg-|\.env$|\.bak-|\.before-|\.old$)' "$ARCHIVE_LIST" >&2 || true
  exit 1
fi
if ! grep -Fqx 'dumpbox-release/native/src-tauri/src/lib.rs' "$ARCHIVE_LIST"; then
  echo 'ERROR: complete source archive is missing the native client source.' >&2
  exit 1
fi

if ! ln -- "$ARCHIVE_TMP" "$OUT"; then
  echo "ERROR: Refusing to overwrite existing release archive: $OUT" >&2
  exit 1
fi
rm -f -- "$ARCHIVE_TMP"
ARCHIVE_TMP=""

# A checksum file lets operators verify the archive before use. Never overwrite.
SUMS="${OUT}.SHA256SUMS"
SUMS_TMP="$(mktemp "$(dirname -- "$SUMS")/.dumpbox-sums.XXXXXX")"
printf '%s  %s\n' "$(sha256sum "$OUT" | cut -d' ' -f1)" "$(basename -- "$OUT")" > "$SUMS_TMP"
if ! ln -- "$SUMS_TMP" "$SUMS"; then
  echo "ERROR: Refusing to overwrite existing checksum file: $SUMS" >&2
  exit 1
fi
rm -f -- "$SUMS_TMP"
[[ -s "$SUMS" ]] || { echo "ERROR: Checksum file is empty" >&2; exit 1; }

echo "Release archive created: $OUT"
echo "Checksum file created: $SUMS"
ls -lh "$OUT"
