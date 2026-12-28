# DumpBox release notes
## 1.1.4 — 2026-12-28

**Status: published.** Source-level maintenance release on v1.1.3: no
schema migration, no data conversion, and no new server or desktop binaries
are published — existing v1.1.3 installations continue running without
changes. The release is tagged `v1.1.4` on GitHub Releases; see
`CHANGELOG.md` for the full change list.

### What's fixed

- **Session management.** New Settings → Security → Manage sessions screen
  lists active sessions, marks the current session, shows device/browser
  information, creation time, last activity and expiration, and allows
  individual session revocation or revoking all other sessions without
  signing out of the current device. Includes frontend and backend tests
  covering listing, revocation, unauthorized access, cross-user prevention,
  current-session handling and administrator permissions.
- **ZIP download deduplication.** `uniqueArchiveEntryName` guarantees
  collision-free ZIP entry names across `/api/files/zip` and share downloads.
  Duplicate names receive deterministic suffixed names (e.g. `report (1).pdf`)
  while preserving extensions, folder structure and case-insensitive Windows
  safety. Includes unit and integration tests verifying all entries are unique
  and all expected file contents are present.
- **Documentation.** Release docs updated to identify v1.1.4 as the current
  release; build instructions and testing evidence clarified.
- **Rust security audit.** `cargo audit` added to CI against both Cargo
  lockfiles; `zbus` upgraded 6.8.0 → 6.9.0 (fixes RUSTSEC-2026-0724).
  `rand` is not upgraded to 0.10 due to dependency constraints with
  `num-bigint-dig` and `oo7`.
- **CI.** Security audit job added; all 7 checks pass on push and pull request.

### Installing / upgrading

No upgrade is required for existing v1.1.3 installations. No forced
reinstall, database migration, storage directory change or credential reset
is needed.

## 1.1.3 — 2026-12-16

**Status: published with this release.** Bugfix release on v1.1.2: no
schema migration and no data conversion; accounts, files, Trash contents,
settings, storage layout and the session secret are all preserved. The
release is tagged `v1.1.3` and published on GitHub Releases with the server
bundle, the Linux desktop packages and `SHA256SUMS` covering all three
assets; see `CHANGELOG.md` for the full change list.

### What's fixed

- **WebDAV deletions no longer resurrect.** Files deleted over WebDAV
  could reappear as new uploads because the WebDAV lifecycle lacked the
  SMB-view tombstone hooks. Deleting a logical name now also trashes every
  duplicate active row for that name (same user only).
- **First downloads are consistent.** PROPFIND, HEAD and GET now report
  the same ETag, Last-Modified and Content-Length derived from the
  physical file, so first-time random-access reads (Range/If-Range) behave
  correctly.
- **Folder Trash is protected the same way.** Trashing or expiring a
  folder tombstones its files' inodes for the SMB view; restoring a
  folder recreates its SMB entries.
- **SMB size recording self-heals.** Files adopted over SMB while still
  being written no longer keep a stale prefix size in the database.

### Installing / upgrading

Server: see `docs/UPGRADE-1.1.3.md` for the in-place Docker upgrade and
rollback procedure. Desktop: download the 1.1.3 AppImage or `.deb` asset
and `SHA256SUMS`, verify the checksum, then install over the existing
package — your server address and login are preserved.

## 1.1.2 — 2026-12-03

**Status: published.** Incremental desktop update on v1.1.1. The release is
tagged `v1.1.2` and published on GitHub Releases with the Linux desktop packages
and `SHA256SUMS`; checksums are recorded in `RELEASE-MANIFEST.md`. The server
is unchanged at v1.1.1 and does not need to be upgraded for this release.

### What's new

- **Lowercase launcher branding.** The Linux desktop launcher now shows
  `dumpbox` (lowercase) in the application menu, matching the product name.
  Both the Debian package and the AppImage integration carry `Name=dumpbox`
  and `StartupWMClass=dumpbox`. The AppImage artifact name is now
  `dumpbox-<version>-x86_64.AppImage`.
- **PDF fullscreen parity.** The desktop bundles the current web interface,
  including the PDF viewer fullscreen fix and its expanded-view fallback from
  the v1.1.1 server frontend.

### Desktop assets

| Asset | SHA-256 |
|---|---|
| `dumpbox-1.1.2-x86_64.AppImage` | `b255525129296f880a9e826a54d14e9ba81e4f7c3d27f83d02e49a4a9bf40812` |
| `dumpbox-client_1.1.2_amd64.deb` | `40e07875432b5dcbd0e0f092b90ccff4ef91507f854093bab331424497f9ac12` |

### Installing / upgrading

Download the package and `SHA256SUMS`, verify the checksum, then:

- AppImage: `chmod +x dumpbox-1.1.2-x86_64.AppImage && ./dumpbox-1.1.2-x86_64.AppImage`
  (optionally integrate it into the application menu).
- Debian: `sudo apt install ./dumpbox-client_1.1.2_amd64.deb` — installing over
  an existing `dumpbox-client` package preserves your settings, server address
  and login. To roll back, install the previous package (e.g. the 1.1.0
  package from the v1.1.0 release) over it.

The server remains compatible at v1.1.1 and does not require a forced upgrade.

## 1.1.1 — 2026-12-03

**Status: published.** Incremental server update on v1.1.0. The release is
tagged `v1.1.1` and published on GitHub Releases with the server bundle and
`SHA256SUMS`; checksums are recorded in `RELEASE-MANIFEST.md`.

### What's new

- **Human-readable SMB filenames.** With the opt-in SMB view enabled, Samba
  shares show the original filenames instead of generated storage names. The
  physical files and database stay authoritative; the view is a hardlink
  projection. SMB uploads, renames, moves and deletions are reconciled back
  into DumpBox, and deleting over SMB moves the file to Trash so restore and
  retention work. Cross-user isolation, tombstones and a bulk-deletion guard
  prevent resurrection and accidental mass deletion.
- **WebDAV display names.** PROPFIND now returns the original filename as
  `D:displayname`, and WebDAV MOVE stays stable while the SMB view reconciles.
- **PDF viewer fixes.** Opening a PDF no longer blanks the application (missing
  React `Suspense` import), and PDF.js is pinned to 4.10.38 with a compatibility
  path for browsers missing `Uint8Array.prototype.toHex`.
- **Working PDF fullscreen.** The fullscreen button uses the browser Fullscreen
  API and expands the document area. Escape exits fullscreen without closing
  the viewer; a second Escape closes it. Blocked or unsupported fullscreen
  falls back to an expanded in-page viewer. Desktop and mobile layouts resize
  correctly on entry and exit.
- **Media preview fallback.** Unplayable video/audio shows an explanation and a
  download button instead of a silent failure.

### Upgrading

Server: download `dumpbox-server-1.1.1.zip` and `SHA256SUMS`, verify the
checksum, unzip into a new folder, copy your existing `.env` in, and run
`./upgrade.sh`. The supported in-place procedure backs up first, keeps the
previous image and container for rollback, preserves the database, storage,
accounts, settings and session secret, and restores automatically if the
health check fails. v1.0.0 and v1.1.0 installations are supported.

The SMB virtual view is optional. Enable it with
`DUMPBOX_SMB_VIRTUAL_NAMES=1` and `DUMPBOX_SMB_VIEW_ROOT=/storage/smb-view`
(the view root must share the storage filesystem). Samba's DumpBox share must
point at `<view-root>/u<id>` and must not use the `recycle` module; see
`docs/SMB-VIRTUAL-NAMES.md`.

Desktop clients were last published with 1.1.0 and were not rebuilt for 1.1.1;
they remain compatible with a 1.1.1 server, but their bundled web interface does
not include the 1.1.1 PDF viewer changes. Use the browser client for those
changes. There is no automatic updater.

## 1.1.0 — 2026-12-02

**Status: published.** Incremental update on v1.0.0. The release is tagged
`v1.1.0` and published on GitHub Releases with the assets generated by the
documented build process; their checksums are verified in
`RELEASE-MANIFEST.md` and in the release's `SHA256SUMS`. See
[the v1.1.0 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.0).

### What's new

- **PDF preview inside DumpBox.** PDFs now open in the app using a locally
  bundled PDF.js viewer (page navigation, zoom, fit-width, download), streamed
  through the authenticated preview endpoint. The previous sandboxed `<iframe>`
  caused browsers to hand PDFs to an external viewer; the same fix applies to
  public-share PDF previews. PDF.js and its worker are lazy-loaded so startup
  cost is unchanged, and no external service receives file data.
- **Nested-folder category tabs.** Photos, Videos, Audio and Docs tabs now
  match the current folder and all its descendants. Opening a file that is not
  in the currently displayed list no longer fails silently. Verified with
  spaces and special characters in folder names and at two nesting levels.
- **MIME detection.** Uploads carrying `application/octet-stream` are
  identified from file signatures, including HEIC mislabelled as `.jpg`;
  inference is consistent across multipart uploads, WebDAV PUT and local
  imports, and preview/download responses use the corrected MIME type. Missing
  MIME values in existing file records were backfilled once (metadata-only,
  physical files untouched).
- **Server upgrade path.** `./upgrade.sh` now migrates a v1.0.0 installation
  to the v1.1.0 image tag automatically; a custom pinned image is left
  unchanged. Upgrade still backs up first, keeps the previous image for
  rollback and restores automatically if the health check fails.
- **Regression tests** for MIME inference, PDF preview (private and public
  share), nested-folder tabs and `kindOf` classification.

### Upgrading from 1.0.0

Server: download `dumpbox-server-1.1.0.zip` and `SHA256SUMS`, verify the
checksum, unzip into a new folder, copy your existing `.env` in, and run
`./upgrade.sh`. No uninstall/reinstall is involved; database, storage, session
secret and settings are preserved. Desktop clients have no automatic updater:
install the new `.deb` or AppImage over the previous one; the server address
and login live in user settings and survive the update. See
`docs/UPDATES-AND-ROLLBACK.md`.

## 1.0.0 — release notes (published 2026-11-30)



DumpBox is a self-hosted file workspace. You run one server on a Linux machine
you own, keep files in storage directories you choose, and use it from a
browser on a computer, phone or tablet — or from the optional Linux desktop
client. It provides folders, search, previews, notes, expiring share links,
temporary Drop Rooms, a receiving-link workflow (Universal Drop) and
peer-to-peer device transfers (LocalDrop). Accounts are local to your server;
there is no hosted account service, analytics, telemetry or automatic update
check.

## Major capabilities

Implemented in the source tree and covered by local automated checks:

- **Files:** upload, browse, search, sort, rename, move, copy, folder ZIP
  download, quick media filters, a Trash with restore and permanent delete,
  per-account quotas and a storage meter.
- **Sharing:** internal shares and public links with expiry, password,
  download limits, one-time use, QR codes and revocation.
- **Receiving:** Drop Rooms (temporary, server-hosted) and Universal Drop
  (quarantine-and-accept receiving links, off by default).
- **Network access:** WebDAV with device tokens at `/dumpbox/webdav/`;
  host-side SMB integration via an operator-run setup script.
- **Server Admin:** accounts, roles (User/Administrator), quotas, storage,
  services, activity, backups and maintenance. Two roles only; no
  fine-grained permissions.
- **Desktop client:** Linux AppImage (primary) and Debian `.deb`, built from
  the included Tauri source, connecting to the same server as the browser.
- **Appearance:** three themes (Liquid Glass, Obsidian, Temporal) with
  light/dark/system modes, accent colours and per-account saved settings.

**Verification scope:** the release operator confirmed manual and device
testing for Android/tablet use, actual Local Drop transfer, WebDAV, backup
restoration, Universal Drop and the copy-destination, Trash/Restore and
one-time checks (D-1/D-2/D-3/D-7); the 30-day expiry waiting test was waived
in favour of server-side expiry verification. The move/copy content-download
regression (F1–F4) is covered by automated and isolated checks. The full
record is in [the acceptance record](docs/MANUAL-ACCEPTANCE-PLAN.md). These
completed tests must not be repeated.

## Server and desktop availability

| Item | Status |
| --- | --- |
| Generic Linux x86_64 server bundle (`dumpbox-server-1.0.0.zip`) | Published release asset |
| Linux x86_64 AppImage (primary client) | Published release asset |
| Debian-family `.deb` (additional client) | Published release asset |
| Combined `SHA256SUMS` | Published release asset covering the three packages above |
| RPM, Flatpak, Arch packages; native macOS/Windows/mobile clients | Not built |

The server is Linux-only. Desktop clients need WebKitGTK 4.1 and GTK 3 system
libraries, which is the main compatibility constraint across distributions;
no clean-host installation on additional distributions is claimed. The
AppImage and `.deb` are **not signed** and byte-for-byte reproducibility is
**not claimed**. See
[docs/reference/CLIENT-PROVENANCE.md](docs/reference/CLIENT-PROVENANCE.md) and
[docs/PLATFORM-SUPPORT.md](docs/PLATFORM-SUPPORT.md).

## Installation and prerequisites

First install:

1. On a generic Linux x86_64 host with Docker Engine 24+ and Compose v2,
   download `dumpbox-server-1.0.0.zip` and `SHA256SUMS` from the
   [official 1.0.0 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0),
   then run `sha256sum -c SHA256SUMS`.
2. Unzip and run `./install.sh` from inside the bundle. It asks where to keep
   data and storage, generates a private `.env`, builds the image and starts
   the service bound to `127.0.0.1`.
3. Open the printed URL (normally `http://127.0.0.1:3070/dumpbox/`) in a
   browser **on the server machine** and create the owner account.
4. Add other people in Server Admin → Accounts; registration is off by
   default.
5. Configure HTTPS or a VPN before any remote access; see
   [docs/REMOTE-ACCESS.md](docs/REMOTE-ACCESS.md).
6. Set up backups once real files are present; see
   [docs/BACKUP-RESTORE.md](docs/BACKUP-RESTORE.md).
7. Install the desktop client separately from
   [docs/CLIENT-INSTALL.md](docs/CLIENT-INSTALL.md); it joins the server and
   never hosts files or creates accounts.

Upgrade: back up first, update the server, then the clients. See
[docs/UPDATES-AND-ROLLBACK.md](docs/UPDATES-AND-ROLLBACK.md). Source-level
install instructions for developers are in [docs/INSTALLATION.md](docs/INSTALLATION.md);
they are not the supported path for new users.

## Security and privacy

- Files, database and backups stay in the directories you choose on your own
  Linux host. Accounts are local; no hosted identity or third-party sign-in.
- bcrypt password hashes, HttpOnly/SameSite cookies regenerated at login, and
  origin checks on state-changing requests. Share links can expire, be
  password-protected, limited and revoked. Device tokens control WebDAV.
- First-run setup is restricted to a browser on the server. Remote access is
  something you configure (HTTPS reverse proxy or VPN); DumpBox does not set
  it up for you.
- **No encryption at rest.** Files and notes are plaintext on disk; notes
  marked "secret" are masked on screen but not encrypted. HTTPS protects
  transport only.
- LocalDrop is the data-flow exception: file bytes travel browser-to-browser
  over WebRTC and DumpBox relays only signalling; the default ICE setup
  contacts a public STUN server, and configured TURN relays carry transfers
  when a direct path is unavailable.
- Do not open public issues for security defects. The repository's private
  vulnerability-reporting setting has not been verified as enabled and no
  alternate private contact is published; see [SECURITY.md](SECURITY.md) for
  the current limitation and do not post sensitive details publicly.

## Known limitations

- No encryption at rest, no automatic update channel, no built-in remote-access
  setup; two built-in roles only.
- No native mobile app; phones and tablets use the browser.
- SMB host integration, kernel quotas and fanotify watching are implemented but
  not automatically enabled; they remain host-operator responsibilities.
- Desktop packages are unsigned and are built for Linux x86_64 only; no
  clean-host installation on additional distributions is claimed.
- The supported Docker build can fail with `ECONNRESET` on some fresh hosts;
  the installer builds with host networking by default and supports
  `DUMPBOX_BUILD_NETWORK=bridge`.
- Full detail: [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md).

## Compatibility supported by evidence

- Server on generic Linux x86_64 with Docker Engine 24+ / Compose v2: the
  supported target; Docker Compose configuration validated offline.
- Browser access: the primary interface; no native mobile app. Android and
  tablet browser use was completed and confirmed by the release operator.
- Linux x86_64 AppImage and `.deb`: built and launched in the available Linux
  environment only; no other distribution is claimed as tested.
- Node 20.19+ or 22.12+ for source installs; the Docker image pins Node
  22.23.3.

## Attribution and licensing

DumpBox is **MIT** ([LICENSE](LICENSE)). The former GPL-3.0-only session store
and the `error@4.4.0` attribution gap were removed from the release source;
DOCX export and session behaviour are preserved by project-owned MIT code.
Third-party licences and evidence are in
[docs/THIRD-PARTY-NOTICES.md](docs/THIRD-PARTY-NOTICES.md) and
[docs/LICENSE-DECISION.md](docs/LICENSE-DECISION.md). Contributors are listed
by GitHub handle only; no real names or identities are inferred.

## Verified vs not verified

**Verified:** licensing cleanup; source manifest and reproducible public
archive; privacy gates; Gitleaks; shell syntax/ShellCheck; JSON/YAML parsing;
version consistency; offline Docker-installer checks; the integrated
move/copy content-download fix (`scripts/test-file-path-resolution.js`);
the isolated suite (43/43 files, 319/319 tests); all required CI, security
and release-packaging checks on the final candidate, on `main` and on the
release tag; and the built AppImage, `.deb`, server ZIP and combined
`SHA256SUMS` (checksums verified from the published assets).

**Not claimed:** clean-host installation on additional distributions, a
second-machine build, byte-for-byte reproducibility, signed desktop packages,
or interoperability with every third-party WebDAV/DAV client. Optional further
validation (for example separate-device Tailscale, a real SMB host/share or a
reverse proxy) is outside the operator-confirmed acceptance set and is not a
release blocker.

The operator-confirmed acceptance record and the automated CI results together
are the evidence behind the 1.0.0 release; see
[docs/MANUAL-ACCEPTANCE-PLAN.md](docs/MANUAL-ACCEPTANCE-PLAN.md) and
[docs/ACCEPTANCE-CHECKLIST.md](docs/ACCEPTANCE-CHECKLIST.md).
