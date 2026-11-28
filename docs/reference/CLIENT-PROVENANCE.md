# Linux desktop client — build provenance

## Status

Both Linux client packages were rebuilt from the exact source in this release
candidate after the dependency graph was aligned and the licensing changes were
applied. The build used clean, lockfile-driven `npm ci` installs in this tree
(no symlinked `node_modules`). Full build logs are retained as private evidence
outside the public repository.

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
| SHA-256 | `60e8d8436b7f3257c758a971474e674925a3ec7b5a1652960f15d9332f049b15` | `a70be606d33f2468f593024e7e71b21841567d40927df920d8f074e766f0164b` |
| Format | self-mounting AppImage (SquashFS + AppRun), mode 755 | Debian binary package, amd64 |
| Declared/required libraries | bundles most GTK stack; still needs host glibc, libwebkit2gtk-4.1 and GTK 3 runtime | `libwebkit2gtk-4.1-0`, `libgtk-3-0` |
| Maintainer field | n/a | `dumpbox` |
| Source revision | No Git metadata in this tree; binding is by identical source copy, clean lockfile install and embedded asset hashes | same |

The server archive `dumpbox-server-1.0.0.zip` is a separate artefact;
its SHA-256 is `042428c1be580ed1f4ed45e21fd16f8fc9d08a00eea6704cb311d3956a75b469`.
The three public release files are listed in `release/SHA256SUMS`; the desktop
integration helpers are source files in `deploy/desktop/` and are checksummed in
`SOURCE-MANIFEST.sha256`.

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

Both packages carry the project MIT notice. The `.deb` bundles `copyright`,
`THIRD-PARTY-NOTICES.md` and `THIRD-PARTY-LICENSE-TEXTS.md`; the AppImage
carries the client binary, its desktop entry and icon files. The AppImage
payload contains no server-side JavaScript, database or deployment files.

## Runtime verification performed here

- The final AppImage was unpacked with `--appimage-extract` and its payload
  inspected: client binary, matching webview assets, desktop entry, icons.
  No server artefacts are present.
- The final AppImage was launched with a synthetic isolated `HOME` and
  `XDG_CONFIG_HOME`/`XDG_DATA_HOME`. It started a local client gateway on
  `127.0.0.1:37681`; `GET /dumpbox/` returned HTTP 200 and the page title was
  `dumpbox`. No server was started and the live installation was untouched.
  The test process was then stopped.
- The Debian package was inspected with `dpkg-deb -I` and `dpkg-deb -c`:
  Package `dumpbox-client`, Version `1.0.0`, Architecture `amd64`, correct
  dependencies, notices and icon resources.

## Not verified

- Clean installation/launch on a freshly installed Debian, Fedora, Arch or
  Pop!_OS machine was **not** performed. Verification was on this host only.
- A real UmbrelOS device was not available, so UmbrelOS support is documented
  as not validated.
- No clean-room build on a second machine was performed, so byte-for-byte
  reproducibility is **not** claimed.
- No signing or attestation was applied.
- The packages were not published, uploaded or installed over any live system.

Verify the shipped files with:

```sh
cd release
sha256sum -c SHA256SUMS
./DumpBox-1.0.0-x86_64.AppImage --appimage-extract   # inspect payload
dpkg-deb -I dumpbox-client_1.0.0_amd64.deb
dpkg-deb -c dumpbox-client_1.0.0_amd64.deb
```
