# DumpBox native client

The native client is a Linux desktop shell around the shared web interface. A
Rust/Tauri application provides a loopback gateway and native save dialogs;
`native/transport` contains the authenticated streaming transport.

## Security model

- The gateway binds to IPv4 loopback on an ephemeral port and protects routes
  with a per-launch cookie. Host and mutation Origin values are checked.
- The gateway connects only to validated DumpBox server URLs, pins DNS,
  requires HTTPS for public addresses, verifies TLS and refuses redirects.
- Access tokens remain in Rust memory. Linux refresh-token persistence uses
  the desktop Secret Service through `oo7`; passwords are not stored.
- Backend authentication, roles and permissions remain authoritative.

## Build and checks

Use the official Tauri 2 Linux prerequisites, Rust/Cargo, and Node.js. From the
repository root:

```sh
npm ci
npm --prefix frontend ci
npm --prefix native ci
npm --prefix native run build:web
cargo fmt --manifest-path native/src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path native/transport/Cargo.toml
cargo check --locked --manifest-path native/src-tauri/Cargo.toml
```

To build a local debug application, install the Tauri CLI and run
`cargo tauri build` from `native/src-tauri`. CI defines format, transport-test
and compile checks; a passing CI run must be confirmed for the source revision
before publication.

## Release package status

The primary desktop download is `DumpBox-1.0.0-x86_64.AppImage`, built from this
source; the additional `dumpbox-client_1.0.0_amd64.deb` was rebuilt from this
source as well. Both have recorded build commands and checksums in
[`docs/reference/CLIENT-PROVENANCE.md`](../docs/reference/CLIENT-PROVENANCE.md).
Launch was checked only in the available Linux environment, not on clean
Fedora/Arch/Pop!_OS machines.

The AppImage requires a Linux x86_64 host with WebKitGTK 4.1, GTK 3 and FUSE;
the .deb targets Debian-family amd64 systems with WebKitGTK 4.1 and GTK 3
runtime libraries. RPM, Flatpak and Arch packages are not built; Android, iOS,
macOS and Windows packages are not provided.
