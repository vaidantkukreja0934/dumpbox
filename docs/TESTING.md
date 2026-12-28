# Testing DumpBox

This page explains how to run the automated tests and what they cover. It is
written for contributors and for maintainers preparing a release.

> The automated suite is one part of the 1.1.1 evidence. The completed manual
> and device acceptance work is recorded in the
> [acceptance record](MANUAL-ACCEPTANCE-PLAN.md) and
> [checklist summary](ACCEPTANCE-CHECKLIST.md); do not repeat it.

## What the suite covers

DumpBox has two automated integration layers plus unit and native checks:

| Layer | Command | What it checks |
| --- | --- | --- |
| Docker regression suite (primary, v1.1.1+) | `bash test/run-tests.sh` | Builds a fixture server from the `dumpbox/server:1.1.1` image (override with `DUMPBOX_IMAGE`): unit tests, API integration, real SMB system tests, and seven upgrade/rollback checks. Optional real-browser phase with `USE_BROWSER_REGRESSION=1`. |
| Node integration suite (host) | `bash scripts/test-isolated.sh` | Database migrations, authentication and sessions, quotas, storage layout, trash, sharing, Universal Drop, WebDAV, SMB helpers, backup/restore, upgrade safety, release archives, API v1. Runs a real backend on `127.0.0.1:3072` against a throw-away data directory; never touches an installed DumpBox. |
| Frontend unit tests | `npm --prefix frontend run test:unit` | React components, helpers and appearance synchronisation |
| Native client checks | `cargo test --locked --manifest-path native/transport/Cargo.toml` and `cargo check --locked --manifest-path native/src-tauri/Cargo.toml` | Transport streaming, authentication plumbing and compilation of the Tauri shell |

The isolated suite starts a real backend on `127.0.0.1:3072` against a
throw-away data directory, then runs every `scripts/test-*.js` integration
test. It never touches an installed DumpBox, its database or its uploaded
files. The Docker regression suite (`test/run-tests.sh`) instead runs inside
disposable containers using the release image; it is the suite used for the
v1.1.1 release verification.

## Prerequisites

- Linux (the suite is developed and run on Linux).
- Node.js 22 and npm 10.
- `bash`, `curl`, `ss` (iproute2), `tar`, `unzip`, `cpio`.
- Optional for the SMB tests: `smbpasswd`, `pdbedit`, `testparm` and the SMB
  helper installed by `scripts/install-smb-helper.sh`. Tests that need these
  skip or use a sandbox when they are unavailable.
- At least 1.5 GB free on the filesystem used for temporary data. The
  backup/restore drill reserves about 512 MiB while it runs.

## First-time setup

```sh
npm ci
npm --prefix frontend ci
npm --prefix native ci          # only needed for native checks
```

`npm ci` installs from the committed lockfiles. Do not use `npm install` when
validating a release candidate, because it can rewrite the lockfile.

## Run everything

From the repository root:

```sh
bash scripts/test-isolated.sh
```

The script:

1. Refuses to start if port 3072 is already in use.
2. Creates `/tmp/dumpbox-test-*` for data and storage.
3. Runs the migration, security and storage tests.
4. Starts the isolated backend.
5. Runs the HTTP-level integration tests.
6. Runs the frontend unit tests.
7. Verifies the release archive and the Docker installer.
8. Removes the temporary directory on exit.

The separate asset-parity check (`node scripts/test-frontend-dist-drift.js`)
compares `frontend/dist` with the native webview copy; it requires `npm run
build` first and is run by CI after the build step, not by this script.

A full run takes several minutes and needs roughly 1–2 GB of free space.

If `/` has less than 1.5 GB free, point the suite at another filesystem:

```sh
DUMPBOX_TEST_TMP_BASE=/path/to/spacious/tmp bash scripts/test-isolated.sh
```

The path must exist and be writable. Do not point it at live DumpBox storage.

## Run one test

Most integration tests are standalone Node scripts. Start from a disposable
directory and give them the same environment the suite uses:

```sh
export DUMPBOX_DATA_DIR="$(mktemp -d)/data"
export DUMPBOX_STORAGE_DIR="$(mktemp -d)/storage"
export DUMPBOX_SESSION_SECRET="local-test-secret"
export DUMPBOX_TEST_FIXTURE=1

node scripts/test-webdav.js
node scripts/test-universal-drop.js
node scripts/test-backup-restore-drill.js
```

Some tests start their own server and some expect one already running on
`127.0.0.1:3072`; read the header of the script you are running. The
authoritative sequence is always `scripts/test-isolated.sh`.

Frontend tests can be filtered with the usual Vitest arguments:

```sh
npm --prefix frontend run test:unit -- src/components/FileList
```

## Release gates

The gates that were run for the v1.1.1 release (and remain the gate set for
future releases):

```sh
bash test/run-tests.sh          # Docker suite: unit, API, SMB system, upgrade/rollback
bash scripts/test-isolated.sh   # host Node integration suite
node scripts/test-file-path-resolution.js
bash scripts/test-privacy-gates.sh
bash scripts/test-source-manifest.sh
node scripts/generate-source-manifest.sh
```

`test-file-path-resolution.js` is the focused regression check for the
move/copy content-download fix: it asserts a byte-for-byte SHA-256 match for
downloads after move, copy, nested move, parent rename and trash/restore, plus
cross-user rejection. `test-privacy-gates.sh` checks for private paths,
hostnames and obvious secrets. `test-source-manifest.sh` verifies `SOURCE-MANIFEST.sha256` against
the working tree. Regenerate the manifest only after the source is final.

The release archive check is part of the isolated suite:

- `scripts/test-release-archive.sh` verifies the built server ZIP contains the
  expected files and no private or generated data.

Asset parity is checked separately, after a build:
`scripts/test-frontend-dist-drift.js` verifies the built `frontend/dist` matches
the native webview copy.

For the v1.1.1 release the browser acceptance was additionally run as a
real-browser regression on both desktop (1280×900) and mobile (390×844)
viewport sizes against the release image — see `test/browser/pdf-blank-regression.mjs`
and the release notes.

See [Build and release](BUILD-AND-RELEASE.md) for the full packaging sequence.

### v1.1.1 verification evidence

The v1.1.1 release was built from the final source and the resulting image.
Verification actually executed for this release:

- **Full suite:** `bash test/run-tests.sh` against the rebuilt
  `dumpbox/server:1.1.1` image — fixture build, unit, API integration, real SMB
  system and seven upgrade/rollback checks passed (`ALL TESTS PASSED`).
- **Real-browser PDF regression:** login, PDF canvas render, page count,
  navigation, fullscreen entry at 1280×900, Escape exit with the viewer still
  open, re-entry, visible Exit control, second Escape closing the viewer, file
  list and search — passed with zero console/page errors.
- **Mobile layout:** 390×844 viewport — toolbar fits, no horizontal page
  overflow, fullscreen fills the viewport, canvas fits width, Escape leaves the
  viewer open — passed.
- **SMB virtual filenames:** upload, rename, move, delete-to-Trash, restore,
  permanent delete, restart persistence, cross-user isolation and WebDAV MOVE
  stability are covered by the SMB and API suites and were exercised against the
  running lab image.
- **Security and packaging:** Gitleaks, Semgrep, ShellCheck, the privacy scan,
  frontend build and Docker build were run against the final tree; results are
  recorded in the release report and `RELEASE-MANIFEST.md`.

These are v1.1.1 results. The v1.1.0 evidence below remains historical; do not
attribute one release's results to the other.

### v1.1.2 verification evidence

The v1.1.2 release is a desktop-only release built from the tagged `v1.1.2`
source (server payload unchanged, still v1.1.1). The verification actually
executed for that release:

- **Frontend unit tests:** `npm --prefix frontend test` (Vitest) — 342 tests
  passed / 46 files (RC=0).
- **Frontend build and drift:** `npm --prefix native run build:web` passed;
  `scripts/test-frontend-dist-drift.js` — 16 files identical, dist drift OK.
- **Desktop builds:** `npx tauri build --bundles deb appimage` succeeded
  (Rust 1.99.1, WebKitGTK 4.1); produced `dumpbox-client_1.1.2_amd64.deb`
  and `dumpbox-1.1.2-x86_64.AppImage`.
- **Debian metadata / desktop integration:** `dpkg-deb -I`/`-c` checks passed
  (Package `dumpbox-client`, Version 1.1.2, correct Depends, `usr/bin/dumpbox`
  present); extracted `.desktop` files (deb and AppImage payload) both contain
  `Name=dumpbox`, `StartupWMClass=dumpbox`, `Exec=dumpbox`, `Icon=dumpbox`;
  `desktop-file-validate` passes both.
- **AppImage payload:** `--appimage-extract` clean; LICENSE/MPL-2.0/
  THIRD-PARTY-NOTICES/THIRD-PARTY-LICENSE-TEXTS present.
- **PDF fullscreen fix inclusion:** the fullscreen fallback string
  (`Fullscreen is not available`) is present in the bundled webview assets of
  both packages.
- **Asset checksums:** `SHA256SUMS` written and self-consistent; sha256
  `40e07875432b5dcbd0e0f092b90ccff4ef91507f854093bab331424497f9ac12` (deb) and
  `b255525129296f880a9e826a54d14e9ba81e4f7c3d27f83d02e49a4a9bf40812`
  (AppImage).
- **Not run locally:** `lintian` (not installed on this host; runs in CI).
  Live desktop GUI launch/fullscreen was not exercised (headless host); the
  bundled frontend is covered by the server-side Chromium fullscreen regression.

### v1.1.4 verification evidence

The v1.1.4 release is a source-level maintenance release on v1.1.3 with no
new binaries. Verification executed for this release:

- **Frontend unit tests:** `npm --prefix frontend run test:unit` — all test
  files pass, including `tests/sessions.test.jsx` (session listing, revoke,
  revoke-all-others, current-session protection, unauthorised access,
  cross-user prevention) and `tests/security-regressions.test.jsx` (ZIP
  dedup and paginated folder listing).
- **Backend tests:** `node test/session-management.test.js` (8/8 pass) and
  `node test/file-operations-zip.test.js` (6/6 pass) cover session listing,
  revocation, unauthorised access, cross-user prevention, current-session
  handling, administrator permissions, error handling, ZIP entry-name
  deduplication, nested folders and case-insensitive collisions.
- **ZIP integration tests:** `backend/test/file-operations-zip-integration.test.js`
  (6/6 pass) inspects real ZIP archives built by `archiver` and parsed with
  `yauzl`, verifying all entries are unique, extensions are preserved, nested
  folder structure is intact, and all expected file contents are present.
- **Rust security audit:** `cargo audit` against both
  `native/transport/Cargo.lock` and `native/src-tauri/Cargo.lock` reports no
  security advisories after upgrading `zbus` 6.8.0 → 6.9.0 (fixes
  RUSTSEC-2026-0724). Remaining yanked-crate warnings are not advisories.
- **Native checks:** `cargo fmt --check`, `cargo test --locked`
  (transport), `cargo check --locked` (src-tauri) all pass.
- **Release archive tests:** `scripts/test-release-archive.sh` verifies the
  built server ZIP contains expected files and no private/generated data.
- **Privacy and secret-scanning checks:** `scripts/privacy-gates.sh`,
  Gitleaks and Semgrep pass against the final tree.
- **Dependency and licence audits:** `npm audit` (root, frontend, native)
  and third-party licence notice generation pass.
- **CI:** All 7 checks pass on push and pull request (backend, frontend,
  packaging, native/Rust, audit, dependency/secret audits, licence inventory).

### v1.1.3 verification evidence

The v1.1.3 release is a server and Linux desktop bugfix release on v1.1.2.
Verification executed for this release:

- **Frontend unit tests:** `npm --prefix frontend test` (Vitest) — all
  test files pass, including `tests/sessions.test.jsx` (session listing,
  revoke, revoke-all-others, current-session protection, unauthorised
  access, cross-user prevention) and ZIP-related regression tests.
- **Backend tests:** `node test/session-management.test.js` (8/8 pass) and
  `node test/file-operations-zip.test.js` (6/6 pass) cover session listing,
  revocation, unauthorised access, cross-user prevention, current-session
  handling, administrator permissions, error handling, ZIP entry-name
  deduplication, nested folders and case-insensitive collisions.
- **ZIP integration tests:** `backend/test/file-operations-zip-integration.test.js`
  (6/6 pass) inspects real ZIP archives built by `archiver` and parsed with
  `yauzl`, verifying all entries are unique, extensions are preserved, nested
  folder structure is intact, and all expected file contents are present.
- **Rust security audit:** `cargo audit` against both
  `native/transport/Cargo.lock` and `native/src-tauri/Cargo.lock` reports no
  vulnerabilities after upgrading `zbus` 6.2.1/6.6.0 → 6.9.0 (fixes
  RUSTSEC-2026-0724). Remaining yanked-crate warnings are not advisories.
- **Native checks:** `cargo fmt --check`, `cargo test --locked`
  (transport), `cargo check --locked` (src-tauri) all pass.
- **Release archive tests:** `scripts/test-release-archive.sh` verifies the
  built server ZIP contains expected files and no private/generated data.
- **Privacy and secret-scanning checks:** `scripts/privacy-gates.sh`,
  Gitleaks and Semgrep pass against the final tree.
- **Dependency and licence audits:** `npm audit` (root, frontend, native)
  and third-party licence notice generation pass.

### v1.1.0 verification evidence

The v1.1.0 release was built from the tagged `v1.1.0` source. The verification
actually executed for that release:

- **MIME inference:** `scripts/test-mime-infer.js` — 29/29 checks passed
  (magic signatures, HEIC-as-`.jpg`, declared-generic fallbacks, extension
  fallback).
- **Frontend regression tests:** `kindof`, `foldertabs` and `pdfviewer`
  Vitest suites — 18/18 passed.
- **PDF preview (backend):** `scripts/test-pdf-preview.sh` — private and
  public-share preview headers (Content-Type `application/pdf`,
  Content-Disposition `inline`), unauthenticated 401, byte-range 206, nested
  folder listing — passed.
- **SMB suites:** `scripts/test-smb-config.js`, `test-smb-config-vfs.js`,
  `test-smb-rule-equiv.js`, `test-smb-install.js` — passed under the
  one-share-per-account contract.
- **Data migration:** `scripts/test-data-migration.js` — 34/34 passed (writable
  owner subtree).
- **OpenAPI and v1 route coverage:** `scripts/test-openapi-v1.js` and
  `scripts/test-v1-route-coverage.js` — passed (including the SMB
  user-password route declaration).
- **Upgrade rehearsal (isolated):** `scripts/test-upgrade-rollback.sh` plus a
  manual v1.0.0 → v1.1.0 fixture rehearsal (image-tag migration, data
  preservation, rollback restore) — passed; details in `RELEASE-NOTES.md`.
- **Packaging:** server ZIP `unzip -t` + internal `SHA256SUMS` verified;
  `.deb` metadata checked with `dpkg-deb -I`; AppImage built and launched in
  the available Linux environment; combined release `SHA256SUMS` verified.
- **CI:** all workflow checks passed on PR #40, on `main` after merge, and on
  tag `v1.1.0` (frontend build + unit, backend, Rust + Tauri, packaging,
  dependency/secret audits, licence inventory).
- **Privacy/secret scans:** `scripts/privacy-scan.sh` and repository secret
  scans — passed.

These are v1.1.0 results. Earlier v1.0.0 evidence remains in the section above
and in the acceptance records; do not attribute v1.0.0 results to v1.1.0 or
vice versa.

## Security tooling

These are expected for a public release and were run for 1.0.0:

```sh
gitleaks detect --config .gitleaks.toml --no-git --source .
semgrep --config=p/default --config=p/security-audit backend
shellcheck -S warning scripts/*.sh deploy/**/*.sh
```

Record the tool versions and any findings you choose not to fix. A semgrep
finding is a lead, not a verdict: check whether the value is validated before
the sink. Do not weaken a control just to silence a scanner.

## Scope and optional further validation

The automated suite does not, by itself, establish clean-host installation on
additional distributions, interoperability with every third-party SMB/WebDAV
client, or behavior on every possible device. Those are optional further
validation, not proof that the completed acceptance testing did not happen:

- Android/tablet and WebDAV use was operator-confirmed; see the
  [acceptance record](MANUAL-ACCEPTANCE-PLAN.md).
- Separate-device Tailscale, a real SMB host/share, a reverse proxy, a second
  physical machine and clean-host installs are outside the confirmed set.

The current platform status is in [Platform support](PLATFORM-SUPPORT.md) and
[Platform matrix](PLATFORM-MATRIX.md).

## Reporting a failure

Include:

- the command you ran;
- the Node, npm, Rust and operating-system versions;
- the failing test name and the full error output;
- whether the failure reproduces on a clean checkout.

Do not attach a real database, uploaded files or a `.env` file. Reduce the case
to a fixture first. Security issues go through [SECURITY.md](../SECURITY.md),
not the public issue tracker.
