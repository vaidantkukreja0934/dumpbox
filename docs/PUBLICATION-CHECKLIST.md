# Publication record — DumpBox 1.0.0

**Status: published and verified on 2026-11-30.**

This document records the final 1.0.0 publication state. It is a historical
release record, not a pre-publication checklist. The release is public at
[GitHub Releases](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0).
The v1.1.0 publication (tag `v1.1.0`, release
[DumpBox 1.1.0](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.0))
followed the same checklist; its state is recorded in `RELEASE-MANIFEST.md`
and in the release's `SHA256SUMS`. The v1.1.1 publication (tag `v1.1.1`,
release [DumpBox 1.1.1](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.1))
is a server-only release following the same checklist; its state is recorded in
`RELEASE-MANIFEST.md` and in the release's `SHA256SUMS`. The v1.1.2 publication
(tag `v1.1.2`, release [DumpBox 1.1.2](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.2))
is a desktop-only release (AppImage + Debian `.deb` + `SHA256SUMS`) following
the same checklist; the server remains at v1.1.1.

## Publication record

- [x] Public repository: [vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox).
- [x] Default branch: `main`; repository visibility: public.
- [x] PR #30 (release preparation) and PR #31 (final documentation) merged.
- [x] Release commit: `38689b132d10c883651157bc5182a71d3508871d`.
- [x] Annotated tag: `v1.0.0`, pointing to the release commit.
- [x] GitHub release: `DumpBox 1.0.0`, published, not a draft or prerelease.
- [x] Exactly four release assets published: AppImage, Debian package, server
      ZIP and `SHA256SUMS`.
- [x] Public asset downloads fetched without authentication and matched the
      published checksums; downloaded files matched the release artifacts.
- [x] Server ZIP integrity and contents inspected; no private configuration,
      database, uploaded files or home-directory paths were included.
- [x] AppImage and Debian package payloads inspected; expected licence files
      were present and desktop packaging checks passed.
- [x] GitHub Actions release workflow on tag `v1.0.0` passed.
- [x] Main-branch CI after the final documentation merge passed all five jobs.
- [x] Source manifest, privacy checks, Gitleaks, dependency audits, frontend
      tests, backend checks, shell checks, Docker configuration and packaging
      checks passed as recorded in the release report and CI.
- [x] MIT licence confirmed by the GitHub repository API; third-party notices
      and licence texts are included in the source and desktop packages.

## Completed acceptance evidence

The release operator confirmed manual and device testing on 2026-11-27:
Android/tablet use, actual Local Drop transfer, WebDAV, backup restoration,
Universal Drop and checks D-1/D-2/D-3/D-7. The 30-day expiry waiting test was
waived by the operator in favour of server-side expiry verification. These are
recorded in [MANUAL-ACCEPTANCE-PLAN.md](MANUAL-ACCEPTANCE-PLAN.md) and
[ACCEPTANCE-CHECKLIST.md](ACCEPTANCE-CHECKLIST.md) and must not be repeated.

- [x] Operator-confirmed manual/device testing recorded as completed.
- [x] Automated CI, security and release checks passed on the tagged source.
- [x] Source manifest, checksums and privacy gates passed.

## Verification boundaries and optional follow-up

These are optional post-publication validation, not unfinished acceptance
testing and not evidence that the completed tests did not happen:

- [ ] Clean-host installation and launch on additional Linux distributions.
- [ ] Separate-device Tailscale, a real SMB host/share and a reverse proxy.
- [ ] Locked-keyring signout, keyboard/screen-reader and iPad/iPhone-specific
      cases beyond the confirmed tablet testing.
- [ ] Verify issue and pull-request templates render as intended.
- [ ] Enable and test GitHub private vulnerability reporting if the owner
      wants that channel; `SECURITY.md` does not claim it is enabled.
- [ ] Continue monitoring the issue tracker and security reports after release.

## Known release limitations

- Desktop AppImage and Debian packages are unsigned.
- Byte-for-byte reproducible builds are not claimed.
- Files, database contents and backups are not encrypted at rest by DumpBox.
  HTTPS protects data in transit only.
- The server distribution is Linux x86_64; native macOS, Windows and mobile
  clients, RPM, Flatpak and Arch packages are not part of 1.0.0.
- SMB host integration and other host-level capabilities require operator
  configuration; they are not silently enabled by the installer.

See [RELEASE-NOTES.md](../RELEASE-NOTES.md),
[RELEASE-MANIFEST.md](../RELEASE-MANIFEST.md),
[KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md),
[PLATFORM-SUPPORT.md](PLATFORM-SUPPORT.md) and
[CLIENT-PROVENANCE.md](reference/CLIENT-PROVENANCE.md) for details.

## Out of scope for the 1.0.0 publication

No app-store submission, Docker registry publication, removable-media
distribution, social-media announcement, licence change or Git history
rewrite was performed as part of this release.
