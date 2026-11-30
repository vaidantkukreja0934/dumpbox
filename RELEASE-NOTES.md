# DumpBox 1.0.0 — release notes

**Status: published 2026-11-30.** The release is tagged `v1.0.0` and the assets
listed below are attached to the GitHub release. Completed acceptance testing
and the remaining technical limitations are recorded below.
See [RELEASE-MANIFEST.md](RELEASE-MANIFEST.md),
[docs/PUBLICATION-CHECKLIST.md](docs/PUBLICATION-CHECKLIST.md) and
[docs/MANUAL-ACCEPTANCE-PLAN.md](docs/MANUAL-ACCEPTANCE-PLAN.md).

## Product overview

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
