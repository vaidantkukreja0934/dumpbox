# Build and release

This page describes how the DumpBox artefacts are produced. It is a
maintainer guide, not a user installation guide.

> Nothing in this document publishes anything. Building creates local files
> under `release/`. Uploading, tagging and creating a GitHub release are manual
> actions that require the owner's explicit approval; see
> [Publication checklist](PUBLICATION-CHECKLIST.md).

## Release identity

| Item | Value |
| --- | --- |
| Repository | `dumpbox` |
| Product | DumpBox |
| Current release tag | `v1.1.4` |
| Published binaries | v1.1.3 (no new binaries for v1.1.4) |
| Server archive | `dumpbox-server-1.1.3.zip` |
| Debian package | `dumpbox-client_1.1.3_amd64.deb` |
| AppImage | `dumpbox-1.1.3-x86_64.AppImage` |
| Checksums | `release/SHA256SUMS` |
| Release notes | `RELEASE-NOTES.md` |

v1.1.4 is a source-level maintenance release. It publishes no new server or
desktop binaries — the v1.1.3 archives remain the current downloadable
packages. Existing v1.1.3 installations continue running without changes;
no forced reinstall, database migration or storage move is required.

The version is declared in `package.json`, `frontend/package.json`,
`native/package.json`, `native/src-tauri/tauri.conf.json` and
`native/src-tauri/Cargo.toml`. Change all of them together, plus
`CHANGELOG.md` and `RELEASE-NOTES.md`. `native/transport/Cargo.toml` is an
internal crate and keeps its own version.

The version is declared in `package.json`, `frontend/package.json`,
`native/package.json`, `native/src-tauri/tauri.conf.json` and
`native/src-tauri/Cargo.toml`. Change all of them together, plus
`CHANGELOG.md` and `RELEASE-NOTES.md`. `native/transport/Cargo.toml` is an
internal crate and keeps its own version.

## Prerequisites

Server bundle and frontend:

- Linux, Node.js 22.23.3, npm 10.9.9
- `zip`/`unzip`, `cpio`, `tar`, `sha256sum`, and `ripgrep` (`rg`) for privacy checks

Desktop client:

- Rust 1.99 or newer and Cargo
- Tauri 2 Linux prerequisites: GTK 3, WebKitGTK 4.1, `librsvg`, `patchelf`,
  `libfuse2` for running the AppImage
- The Tauri CLI pinned in `native/package-lock.json` (`tauri-cli 2.12.4`)

Install JavaScript dependencies from the lockfiles:

```sh
npm ci
npm --prefix frontend ci
npm --prefix native ci
```

Do not run `npm install` while preparing a release: it can rewrite the
lockfiles and break the link between source and binaries.

## 1. Build the web frontend

```sh
npm run build
npm --prefix native run build:web
node scripts/test-frontend-dist-drift.js
```

`npm run build` regenerates the OpenAPI document and builds `frontend/dist`;
`npm --prefix native run build:web` builds the copy embedded by Tauri in
`native/app-dist/dumpbox`. Both directories are gitignored build output, not
committed files. The drift check compares those two directories and fails if
they differ, so both builds must run first.

## 2. Build the server ZIP

```sh
bash deploy/server/build-server-zip.sh
```

The script copies only explicit source paths into a staging directory and
writes `release/dumpbox-server-1.1.3.zip`. It refuses to overwrite an existing
ZIP or `release/SHA256SUMS`, so remove the old files deliberately if you are
rebuilding. The combined `SHA256SUMS` is generated later at release freeze time
(Section 4).

If dependencies or licence metadata changed, regenerate the third-party
register before building the ZIP, DEB and AppImage:

```sh
node scripts/generate-third-party-notices.js
```

That script reads the npm lockfiles and `cargo metadata --locked --offline`, so
the Cargo registry cache must already be populated. It refreshes
`docs/THIRD-PARTY-NOTICES.md` and `docs/THIRD-PARTY-LICENSE-TEXTS.md`, which are
mapped into the ZIP, DEB and AppImage payloads (payload checks run during the
release workflow).

The archive excludes `node_modules`, build output, databases, `.env` files,
editor backups and test fixtures that are not part of the server runtime. The
release test `scripts/test-release-archive.sh` verifies the result.

## 3. Build the desktop client

From the repository root (after section 1 has produced `native/app-dist/dumpbox`):

```sh
cd native
./node_modules/.bin/tauri build --bundles appimage
./node_modules/.bin/tauri build --bundles deb
cd ..
```

The npm-pinned Tauri CLI in `native/node_modules/.bin` is used; `cargo tauri`
is not assumed to exist.

Outputs land under `native/src-tauri/target/release/bundle/appimage/` and
`.../bundle/deb/`. The bundle filenames come from the Tauri configuration;
copy the two files to `release/` using the exact public names above:

```sh
cp native/src-tauri/target/release/bundle/appimage/*.AppImage \
   release/dumpbox-1.1.3-x86_64.AppImage
cp native/src-tauri/target/release/bundle/deb/*.deb \
   release/dumpbox-client_1.1.3_amd64.deb
```

The AppImage is the primary client download. The `.deb` is an additional
package for Debian-family systems. No RPM, Flatpak, Arch, macOS, Windows,
Android or iOS package is produced.

Before building, run the native checks:

```sh
cargo fmt --manifest-path native/src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path native/transport/Cargo.toml
cargo check --locked --manifest-path native/src-tauri/Cargo.toml
cargo audit --manifest-path native/transport/Cargo.toml
cargo audit --manifest-path native/src-tauri/Cargo.toml
```

## 4. Regenerate checksums

For the 1.1.1 release, `SHA256SUMS` covers the server bundle only. The
desktop-integration helpers are source files in `deploy/desktop/` and are
checksummed in `SOURCE-MANIFEST.sha256`. From `release/`:

```sh
sha256sum -c SHA256SUMS
```

To regenerate after replacing an artefact:

```sh
cd release
sha256sum dumpbox-server-1.1.3.zip > SHA256SUMS
sha256sum -c SHA256SUMS
```

## 5. Regenerate the source manifest

Run this only after the source tree is final. Generate the manifest from a
**clean public-source staging tree**, not from the working tree: the latter
contains ignored build output, private reports and local environment files that
must not be fingerprinted for publication.

```sh
TMPBASE=$(mktemp -d /tmp/dumpbox-public-source-final.XXXXXX)
STAGE="$TMPBASE/public-source"
bash scripts/build-public-source.sh "$STAGE"
bash scripts/generate-source-manifest.sh "$STAGE"
cp "$STAGE/SOURCE-MANIFEST.sha256" .
cp "$STAGE/SOURCE-MANIFEST.digest" .
bash scripts/test-source-manifest.sh
rm -rf -- "$TMPBASE"
```

`build-public-source.sh` refuses an existing destination, so `STAGE` must be a
new path inside the temporary parent, not the directory created by `mktemp`.

The manifest records the SHA-256 of every file in the clean staged source. It
exists so a downloaded archive can be checked against the published source.
Regenerating it after editing a file is expected; regenerating it to hide an
unexplained change is not. The generated manifest and digest are world-readable.

## 6. Build the public source archive (optional)

```sh
bash scripts/build-public-source.sh /path/to/empty-staging-dir
```

This produces a source-only archive for publication. It removes internal
reports, screenshots and host-specific diagnostic scripts. Review the file list
before uploading; the script refuses to overwrite an existing archive.

## 7. Verify the result

```sh
bash scripts/test-isolated.sh
bash scripts/test-privacy-gates.sh
bash scripts/test-source-manifest.sh
(cd release && sha256sum -c SHA256SUMS)
unzip -t release/dumpbox-server-1.1.3.zip
```

Also inspect, do not just trust the tests:

- `unzip -l release/dumpbox-server-1.1.3.zip` — no `.env`, database, private
  report, `node_modules` or home-directory paths.
- The 1.1.3 desktop packages are inspected after build (`.desktop` name,
  launcher metadata, AppImage payload, checksums); see
  `docs/TESTING.md` v1.1.3 evidence.
- The 1.1.0 desktop packages remain published on the 1.1.0 release as a
  rollback option; they are not rebuilt or re-uploaded.

## Reproducibility

The build is lockfile-pinned but **not byte-for-byte reproducible**. Tauri and
AppImage tooling embed timestamps and build paths. A second build on another
machine can produce different bytes with the same behaviour.

What is verified for 1.1.3:

- Both client packages were rebuilt from the tagged v1.1.3 source with the
  committed lockfiles; their `SHA256SUMS` match the uploaded assets, and the
  packages report version 1.1.3.
- The launcher templates and built `.desktop` files show `Name=dumpbox` and
  `StartupWMClass=dumpbox`; `desktop-file-validate` passes.
- The bundled webview assets carry the PDF fullscreen fix (fallback string
  present); the frontend unit suite passes.
- Session management panel and ZIP entry-name deduplication are covered by
  unit tests in `frontend/tests/sessions.test.jsx` and
  `frontend/tests/security-regressions.test.jsx`, plus backend tests in
  `backend/test/session-management.test.js` and
  `backend/test/file-operations-zip.test.js`.
- The server bundle is built from the tagged source with the root lockfile,
  its `SHA256SUMS` matches the uploaded asset, and the image reports version
  1.1.3 and OCI label 1.1.3.
- The full automated suite and the real-browser PDF/fullscreen regression pass
  against the final image.

What was verified for 1.1.0:

- `package-lock.json`, `frontend/package-lock.json`,
  `native/package-lock.json` and `native/src-tauri/Cargo.lock` are committed.
- The shipped client was rebuilt from this tree after installing both dependency
  trees from the lockfiles (`npm ci`, `npm --prefix frontend ci`, `npm --prefix
  native ci`). Vite is pinned to 7.3.7 in both locks and all `@tiptap` packages
  resolve to 3.31.4, so a root-only and a frontend-local build produce identical
  webview assets; `node scripts/test-frontend-dist-drift.js` verifies this.
  See [`docs/reference/CLIENT-PROVENANCE.md`](reference/CLIENT-PROVENANCE.md)
  for the exact commands, toolchain and asset hashes.
- Both client packages carry the official black-and-white icon.
- Checksums are recorded in `release/SHA256SUMS` and in
  [`docs/reference/CLIENT-PROVENANCE.md`](reference/CLIENT-PROVENANCE.md).

A clean second-machine build has not been performed. Do not claim it has.

## CI workflows

- `.github/workflows/ci.yml` runs the isolated suite, frontend build and native
  checks (including `cargo audit` against both Cargo lockfiles) on pull
  requests.
- `.github/workflows/security.yml` runs the repository security checks.
- `.github/workflows/release.yml` is manual (`workflow_dispatch`) and has
  `contents: read`. It builds the server ZIP in one job and the desktop packages
  in another. The desktop job downloads the server artifact, verifies its ZIP,
  and assembles a three-file `SHA256SUMS`. All outputs are uploaded as workflow
  artefacts for review. It does not create a release, tag or upload to GitHub
  Releases.

A green local run does not prove the CI run is green. Confirm the workflow
result for the exact commit before publication.

## Disk and time

A full desktop build needs several gigabytes for Cargo `target/` and the
AppImage bundle. Check free space first:

```sh
df -h .
```

Do not start a desktop rebuild on a nearly full disk. Remove only build output
you can regenerate (`native/src-tauri/target`, `frontend/dist`), never source,
databases, backups or release candidates.
