#!/usr/bin/env bash
# Build a clean, public-ready source staging tree (no publishing, no Git init).
set -Eeuo pipefail
ROOT="${DUMPBOX_SOURCE_ROOT:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)}"
DEST="${1:?usage: build-public-source.sh DEST}"
if [[ -e "$DEST" ]]; then echo "ERROR: destination exists: $DEST" >&2; exit 1; fi
mkdir -p "$DEST"

# Whitelist of items that belong in a public source release.
ITEMS=(
  backend frontend scripts tools deploy docs
  README.md LICENSE CHANGELOG.md CONTRIBUTING.md CODE_OF_CONDUCT.md SECURITY.md
  .gitignore .gitleaks.toml .env.example .dockerignore Dockerfile docker-compose.example.yml
  install.sh package.json package-lock.json
  assets .github native RELEASE-NOTES.md RELEASE-MANIFEST.md
)
for i in "${ITEMS[@]}"; do
  [[ -e "$ROOT/$i" ]] || { echo "ERROR: missing release item: $i" >&2; exit 1; }
  if [[ "$i" == native ]]; then
    tar -C "$ROOT" \
      --exclude='native/src-tauri/target' \
      --exclude='native/src-tauri/app-dist' \
      --exclude='native/node_modules' \
      --exclude='native/.git' -cf - native | tar -C "$DEST" -xf -
  else
    cp -a "$ROOT/$i" "$DEST/"
  fi
done

# Strip private engineering evidence and generated/runtime artefacts.
rm -rf -- "$DEST/docs/reports" "$DEST/docs/screenshots"
# Internal planning/engineering documents: historical evidence, not user docs.
# Originals remain in the canonical source tree; they are just not published.
INTERNAL_DOCS=(
  CODE-INVENTORY CORE-ARCHITECTURE
  DUMPBOX-FANOTIFY-INTEGRATION
  DUMPBOX-FINAL-ARCHITECTURE-AND-IMPLEMENTATION-PLAN
  DUMPBOX-IMPLEMENTATION-ROADMAP
  DUMPBOX-NATIVE-CLIENT-PACKAGING-REFRESH
  DUMPBOX-SMB-GAP-ANALYSIS DUMPBOX-SMB-LOGICAL-STRUCTURE-DESIGN
  HOST-ADAPTER-PLAN MIGRATION-PLAN NAS-ARCHITECTURE-INVESTIGATION-20261113
  NAS-ROADMAP NAS-SERVER-DESIGN NEXT-SNAPSHOT-NOTES RELEASE-SOURCE-MANIFEST
  STORAGE-SAFETY UI-REFINEMENT UNIFIED-WEBSITE-PLAN SMB-NFS-INTEGRATION
  PRIVACY-SCAN LICENSE-AUDIT FRONTEND-INTEGRATION
  DUMPBOX-BACKUP-RECOVERY-GUIDE
  NATIVE-APPLICATION-ARCHITECTURE NATIVE-APPLICATION-PHASE-2
  NATIVE-APPLICATION-PHASE-3 NATIVE-LINUX-COMPLETION-MATRIX
  NATIVE-LINUX-MANUAL-ACCEPTANCE DUMPBOX-NATIVE-CLIENT-PACKAGING-REFRESH
  DUMPBOX-USER-ACCEPTANCE-TESTING ANDROID-HANDOFF
  PLATFORM-COMPATIBILITY-MATRIX MODULES
)
for doc in "${INTERNAL_DOCS[@]}"; do
  rm -f -- "$DEST/docs/$doc.md"
done
find "$DEST" -type d \( -name node_modules -o -name dist -o -name target -o -name app-dist -o -name coverage -o -name .git \) -prune -exec rm -rf -- {} +
find "$DEST" -type f \
  \( -name '*.log' -o -name '*.db' -o -name '*.db-wal' -o -name '*.db-shm' \
     -o -name '.session-secret' -o -name '.env' -o -name '*.bak' -o -name '*.bak-*' \
     -o -name '*.backup' -o -name '*.backup-*' -o -name '.pre-*' -o -name '*.before-*' \
     -o -name '*~' -o -name '*.orig' -o -name '*.swp' -o -name '*.tmp.js' -o -name 'no' \
     -o -name '.env.*' -o -name '.git-credentials' -o -name '.netrc' -o -name '.npmrc' \
     -o -name '*.pem' -o -name '*.key' -o -name 'id_rsa*' -o -name 'id_dsa*' \
     -o -name 'id_ecdsa*' -o -name 'id_ed25519*' -o -name 'credentials.json' \) \
  ! -name '.env.example' -delete
bash "$DEST/scripts/privacy-scan.sh" "$DEST"
bash "$DEST/scripts/generate-source-manifest.sh" "$DEST"

echo "Public source staging tree built: $DEST"
echo "Files: $(find "$DEST" -type f | wc -l), size: $(du -sh "$DEST" | cut -f1)"
