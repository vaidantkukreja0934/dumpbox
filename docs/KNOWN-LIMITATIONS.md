# Known limitations (v1.1.3)

These are real, documented limits of the current release, not hidden bugs.
They are listed plainly so you can decide whether dumpbox fits your needs.

## Security and data

- **No encryption at rest.** Files, SQLite data, staged uploads and backups are
  plaintext on disk. HTTPS (which you configure) protects data in transit only.
  See [Data ownership & encryption limits](DATA-OWNERSHIP-AND-ENCRYPTION.md).
- No built-in full-disk encryption or key management. Use your OS's encryption
  if you need it.
- Backups are plaintext; keep them private.

## Platforms and packaging

- The generic Linux server bundle uses Docker host networking bound to
  loopback, so it is **Linux-only**. Docker Desktop on macOS/Windows is not
  equivalent; those hosts need the bridge-mode variant with a TLS proxy.
- ARM64 server images are prepared but not verified on physical hardware.
- The primary desktop download is a Linux x86_64 AppImage built from the
  included source, with an additional Debian `.deb` package. Both need
  WebKitGTK 4.1 and GTK 3 on the target system; the AppImage does not fully
  bundle the system web engine, which is the main compatibility constraint on
  other distributions. RPM, Flatpak and Arch packages are **not included** in
  the v1.1.3 release. The desktop clients are published for v1.1.3, and there is no native macOS, Windows or Android client; use the browser.

## Features and operations

- No automatic updater or update channel; updates are manual.
- Signing out without a connection to the server clears this device's saved
  credential, but the server session it created can remain valid until it
  expires (up to 30 days). To end that session immediately, sign out while
  online. A signed-in session list/revocation screen is available in Settings
  → Security → Manage sessions; the underlying session endpoints are also
  exposed in Server Admin for administrators.
- A brand-new server must be set up once in a browser. The desktop client joins
  an existing server; it does not contain a first-run account-creation form.
- Host Samba provisioning, kernel project quotas and fanotify watching are
  implemented in source and tested in isolation, but are not automatically
  enabled; they remain host-operator responsibilities.
- Remote access requires your own reverse proxy or VPN; dumpbox does not set
  that up for you.
- ZIP downloads assign unique entry names when files share a name, so no two
  entries in a ZIP archive have the same path.
- The note editor can briefly show "Unsaved changes" before settling to
  "Saved".
- Separate-device Tailscale transfer and a real multi-gigabyte per-file Drop
  Room upload were not physically tested; bounded/automated evidence exists.
- UI upload-cancel could not be driven by the test automation, although
  server-side cleanup of aborted uploads is proven.
## Rust dependency security

- **RUSTSEC-2026-0724 (`zbus`) — fixed.** `zbus` (pulled in transitively through
  `ashpd` → `oo7`) was vulnerable to a D-Bus header-field denial of service.
  Fixed by upgrading `zbus` from `6.2.1`/`6.6.0` to `6.9.0` in both
  `native/transport/Cargo.lock` and `native/src-tauri/Cargo.lock`. The advisory
  is medium severity (5.5); the fix is compatible with the `zbus = "6.0"`
  constraints in `ashpd` and `oo7` (both accept `>=6.0.0, <7.0.0`). No
  database migration, storage change or user action is required.
- **Yanked crate warnings (not security advisories).** `cargo audit` reports
  `pin-project-lite`, `field-offset`, `serde`, `serde_core` and `serde_derive`
  as yanked in `native/src-tauri/Cargo.lock`. Yanked crates were removed by
  their authors from crates.io but are not vulnerabilities. They are transitive
  dependencies; no direct fix is available without upgrading the crates that
  require them, which is outside this maintenance cycle. They do not affect
  runtime security.
- Run `cargo audit` against both lockfiles as part of CI
  (`.github/workflows/ci.yml`, `native` job) so regressions are caught on every
  push and pull request.

## Testing boundaries

Where this project says a feature is verified, that means it was tested on the
development host or in a disposable container/environment. It does not mean it
was tested on every distribution or on real hardware. See
[Platform support](PLATFORM-SUPPORT.md) for the evidence classification.
