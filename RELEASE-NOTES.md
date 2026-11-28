# DumpBox 1.0.0

**Version:** 1.0.0 (first public release).

DumpBox provides a self-hosted file server, browser interface and Linux desktop
client. This release includes the generic Linux Docker Compose server bundle,
the MIT source tree, a Linux AppImage as the primary desktop client, and
an additional Debian-family client package.

## Packages

- `dumpbox-server-1.0.0.zip` — generic Linux server bundle.
- `DumpBox-1.0.0-x86_64.AppImage` — primary Linux desktop client, built from the
  included Tauri/native source. Verify with `SHA256SUMS`.
- `dumpbox-client_1.0.0_amd64.deb` — additional Debian-family desktop package,
  also built from the included source.

Both client formats need WebKitGTK 4.1 and GTK 3 system libraries. Launch was
checked only in the available Linux environment; clean-host installation on
Fedora, Arch and Pop!_OS remains untested. See
`docs/reference/CLIENT-PROVENANCE.md` and `docs/PLATFORM-SUPPORT.md`.

Other desktop formats (RPM, Flatpak, Arch) and device-specific UmbrelOS support
are not included as verified packages. See `docs/PLATFORM-SUPPORT.md` for
support boundaries and `docs/DOWNLOADS.md` for publication status.

## Fixed in this release candidate

- Copying a folder into a chosen destination now honours the selected folder;
  previously the copy always landed beside the original.
- Creating a WebDAV device password now returns its ID, so the secret panel can
  be dismissed after revoking a credential.
- Downloading a bundle share now saves a `.zip` file with the right extension.
- An appearance change made on another device no longer silently discards a
  local pending write; the saved profile is adopted and shown instead.
- The desktop app icon now uses the official artwork: a white cube on a pure
  black background, consistent across the app, launcher and packages.

## Verification status

The release includes privacy, source-manifest, full isolated test
suite (318 tests across 43 test files, plus the frontend dist drift check),
focused regressions, a real AppImage launch against a remembered server, and
isolated shell backup/restore checks. These local checks do not constitute a
clean-host installation or a CI run; CI results are reported on the tagged
commit. See `RELEASE-MANIFEST.md` and
`docs/reference/CLIENT-PROVENANCE.md` for evidence and limitations.

## Licensing notes

DumpBox is MIT. The former GPL-3.0-only session store and the `error@4.4.0`
attribution gap were removed from the release source; DOCX export and session
behaviour are preserved by project-owned MIT code. The evidence and the full
third-party register are in `docs/LICENSE-DECISION.md` and
`docs/THIRD-PARTY-NOTICES.md`.
