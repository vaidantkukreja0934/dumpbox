# Linux desktop client — build provenance

## Status

This document is the historical build-provenance record for the **v1.0.0**
desktop client (release candidate evidence). For the current **v1.1.0**
release, see the [v1.1.0 build provenance](#v1110-build-provenance) section at
the end. The recorded build evidence below comes from the v1.0.0 release
candidate after the dependency graph was aligned and the licensing changes were
applied. It used clean, lockfile-driven `npm ci` installs in that tree (no
symlinked `node_modules`). Full build logs are retained as private evidence
outside the public repository. No built packages are present in this source
tree; the published release assets are the authoritative artifacts.

The hashes below are **historical release-candidate values from this host**.
They are not the hashes of the published release artifacts: the release
workflow rebuilt all three packages from the tagged source. Use the published
`SHA256SUMS` attached to the GitHub release for the final files; do not use
these values to accept a downloaded artifact.

This is **not** a claim of byte-for-byte reproducibility: a second build on a
different machine or at a different time may produce different bytes. It *does*
establish that the shipped webview assets are produced deterministically by the
documented clean install and build commands in this tree.

The **AppImage is the primary Linux client download**; the Debian `.deb` is an
additional package for Debian-family systems.

## Packages

| Property | AppImage (primary) | Debian package (secondary) |
|---|---|---|
| File | `DumpBox-1.0.0-x86_64.AppImage` | `dumpbox-client_1.0.0_amd64.deb` |
| Size | 89,467,384 bytes (85.32 MiB) | 8,890,858 bytes |
| Historical RC SHA-256 (unverified) | `60e8d8436b7f3257c758a971474e674925a3ec7b5a1652960f15d9332f049b15` | `a70be606d33f2468f593024e7e71b21841567d40927df920d8f074e766f0164b` |
| Format | self-mounting AppImage (SquashFS + AppRun), mode 755 | Debian binary package, amd64 |
| Declared/required libraries | bundles most GTK stack; still needs host glibc, libwebkit2gtk-4.1 and GTK 3 runtime | `libwebkit2gtk-4.1-0`, `libgtk-3-0` |
| Maintainer field | n/a | `dumpbox` |
| Source revision | No Git metadata in this tree; binding is by identical source copy, clean lockfile install and embedded asset hashes | same |

The server archive `dumpbox-server-1.0.0.zip` is a separate artefact; its
historical RC SHA-256 was
`042428c1be580ed1f4ed45e21fd16f8fc9d08a00eea6704cb311d3956a75b469` and is not
the hash of the published ZIP. The three public release files are listed in the
published `SHA256SUMS`. The desktop integration helpers are source files in
`deploy/desktop/` and are checksummed in `SOURCE-MANIFEST.sha256`.

## Exact build commands

Run in the release candidate root:

```sh
npm ci
npm --prefix frontend ci
npm --prefix native ci
npm run build
npm --prefix native run build:web
node scripts/test-frontend-dist-drift.js     # dist drift OK: 13 files identical
```

Then build both packages from `native/`:

```sh
cd native
CARGO_TARGET_DIR=<existing-local-cargo-target-cache> \
  ./node_modules/.bin/tauri build --bundles deb appimage
```

An existing local Cargo target cache was reused to avoid filling the disk;
`Cargo.lock` is unchanged, so only bundle resources were recreated. No
symlinked `node_modules` tree was used. A fresh checkout can omit
`CARGO_TARGET_DIR` and let Tauri use the default `target/` directory.

Observed toolchain:

```sh
node --version                              # v22.23.3
npm --version                               # 10.9.9
rustc --version                             # rustc 1.99.1
cargo --version                             # cargo 1.99.1
native/node_modules/.bin/tauri --version    # tauri-cli 2.12.4
pkg-config --modversion webkit2gtk-4.1      # 2.52.6
pkg-config --modversion gtk+-3.0            # 3.24.41
```

The npm-distributed Tauri CLI pinned by `native/package-lock.json` was used;
`cargo tauri` is not installed.

## Dependency alignment and asset binding

Earlier packages embedded `main-MQjbQbWw.js`, while a clean install produced
`main-g0IaegSK.js`. The cause was install-order dependency divergence:
`frontend/package-lock.json` pinned Vite 7.3.8 and Tiptap 3.33.0, while the
root lock (and root `overrides.vite`) pinned Vite 7.3.7 and Tiptap 3.31.4.
Tauri's `beforeBuildCommand` resolved either tree depending on whether a local
`frontend/node_modules` existed.

The graph is now frozen on both sides at **Vite 7.3.7, Tiptap 3.31.4, React
19.3.0, @vitejs/plugin-react 5.2.0** (33 `@tiptap*` lock entries copied from the
root lock into `frontend/package-lock.json`). Two independent clean builds
produce identical assets:

| Asset | SHA-256 |
|---|---|
| `main-C1zTDRGl.js` | `0bba63327a9c59b422ab9b55ae23df804d8d4de78001e2fb90c918ac1ebe85db` |
| `Notes-CKJ9bMJn.js` | `858731a6c5936269307995a37e518a5cb37a28e5f4423c7f24f0d740c6b1577a` |

Both hashes were verified inside the shipped AppImage (`--appimage-extract`)
and in the Debian package payload. The exact chunk filename is not a security
property; the property that matters is that the documented clean install
reproduces it.

Earlier hashes (`main-MQjbQbWw`, `main-g0IaegSK`) are install-order artifacts
and are no longer shipped.

## Branding and package contents

Both packages carry the official black-and-white cube icon: the AppImage
embeds hicolor PNGs (16–512 px) and the `.deb` bundles
`usr/share/icons/hicolor/128x128/apps/dumpbox.png` (SHA-256
`cbb061b4baa4fd29f82e4a847102911350ac8e7ce4a4d8279bfe37279cdd4007`).
No blue, gradient or alternative logo is present.

Both package configurations map the project MIT `LICENSE`, `MPL-2.0.txt` and
third-party notices into their payloads. The `.deb` additionally maps
`copyright`, the notices and the MPL text into `/usr/share/doc/dumpbox-client/`.
The AppImage also carries the client binary, its desktop entry and icon files,
and no server-side JavaScript, database or deployment files. Payload presence
was confirmed for the published v1.0.0 artifacts by the release workflow (see
Verification boundaries below).

## Historical runtime evidence (release candidate only)

These observations describe an earlier release-candidate package on this host.
They are **not** verification of the rebuilt release artifacts.

- The RC AppImage was unpacked with `--appimage-extract` and its payload
  inspected: client binary, matching webview assets, desktop entry, icons.
  No server artefacts were observed in that RC payload.
- The RC AppImage was launched with a synthetic isolated `HOME` and
  `XDG_CONFIG_HOME`/`XDG_DATA_HOME`; a local gateway on `127.0.0.1:37681`
  answered `GET /dumpbox/` with HTTP 200 and page title `dumpbox` in that
  session. No server was started and the live installation was untouched.
  The test process was then stopped. This is not evidence about the rebuilt
  AppImage and must be repeated on the final artifact.
- The RC Debian package was inspected with `dpkg-deb -I` and `dpkg-deb -c`:
  Package `dumpbox-client`, Version `1.0.0`, Architecture `amd64`, with the
  expected dependencies and icon resources at that time.

## Verification boundaries

These boundaries describe the v1.0.0 release; the same constraints apply to
v1.1.0 unless stated otherwise in the section below.

- Clean-host installation on every Linux distribution is **not claimed**. The
  AppImage and `.deb` were built by the release workflow and their payloads and
  published checksums were verified; installation on a freshly installed
  Debian, Fedora, Arch or Pop!_OS machine is optional further validation, not a
  completed acceptance item.
- No clean-room build on a second machine was performed, so byte-for-byte
  reproducibility is **not** claimed.
- No signing or attestation was applied; the published checksums are the
  authenticity check available in 1.0.0 and 1.1.0.
- The packages are published as release assets. Use `release/SHA256SUMS` (and
  the copy attached to the GitHub release) to verify the final artifacts; the
  historical RC hashes above are not the published values.
- The rebuilt release packages were inspected by the release workflow; the
  historical RC evidence above documents the earlier build on this host.

Verify the shipped files for the current release with:

```sh
cd release
sha256sum -c SHA256SUMS
./DumpBox-1.1.0-x86_64.AppImage --appimage-extract   # inspect payload
dpkg-deb -I dumpbox-client_1.1.0_amd64.deb
dpkg-deb -c dumpbox-client_1.1.0_amd64.deb
```

## v1.1.2 build provenance

The v1.1.2 desktop packages were built on this host from the tagged `v1.1.2`
source, using the lockfile-driven clean installs above and the same toolchain
(Node 22.23.3, npm 10.9.9, rustc/cargo 1.99.1, tauri-cli 2.12.4, WebKitGTK
2.52.6, GTK 3.24.41). The server payload is unchanged from v1.1.1 and is not
rebuilt. The built files were verified (integrity, `dpkg-deb -I` metadata,
`.desktop` contents, AppImage payload, presence of the PDF fullscreen fallback
in the webview assets, exact sizes and SHA-256 digests) and uploaded to the
v1.1.2 GitHub release; the published `SHA256SUMS` contains their digests:

| Asset | SHA-256 |
|---|---|
| `dumpbox-1.1.2-x86_64.AppImage` | `b255525129296f880a9e826a54d14e9ba81e4f7c3d27f83d02e49a4a9bf40812` |
| `dumpbox-client_1.1.2_amd64.deb` | `40e07875432b5dcbd0e0f092b90ccff4ef91507f854093bab331424497f9ac12` |

The 1.1.2 launcher metadata is `Name=dumpbox` (lowercase) with
`StartupWMClass=dumpbox`; the built `.desktop` files from both the deb and the
AppImage payload pass `desktop-file-validate`. The drift check
`node scripts/test-frontend-dist-drift.js` passed for the build. The same
reproducibility caveats as the earlier records apply: no clean-room
second-machine build, no signing.

## v1.1.0 build provenance

The v1.1.0 desktop packages and server ZIP were built on this host from the
tagged `v1.1.0` source, using the lockfile-driven clean installs above and the
same toolchain (Node 22.23.3, npm 10.9.9, rustc/cargo 1.99.1, tauri-cli
2.12.4, WebKitGTK 2.52.6, GTK 3.24.41). The built files were verified
(integrity, `dpkg-deb -I` metadata, exact sizes and SHA-256 digests) and
uploaded to the v1.1.0 GitHub release; the published `SHA256SUMS` contains
their digests:

| Asset | SHA-256 |
|---|---|
| `DumpBox-1.1.0-x86_64.AppImage` | `b67180b7e0f6397fc89505fe0c25ec46760344d7a3fbb61f9262523cd40a54b8` |
| `dumpbox-client_1.1.0_amd64.deb` | `5544f03f1c37df75c529745b23f973f6cf9bd4d6fcfda4cc2ccaf880040e0de7` |
| `dumpbox-server-1.1.0.zip` | `948b53839d3fd23f16b9b555eb2374c81368912a5dd0b483c6b34a2557448161` |

The 1.1.0 webview asset set changed (PDF.js viewer chunks, recursive category
tabs); the drift check `node scripts/test-frontend-dist-drift.js` passed for
the build. The same reproducibility caveats as the v1.0.0 record apply: no
clean-room second-machine build, no signing.
