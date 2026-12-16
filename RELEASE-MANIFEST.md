# DumpBox release manifest

## 1.1.3 — published assets

**Version:** 1.1.3. The release is identified by the Git tag `v1.1.3` and
published on GitHub Releases. This is a server and Linux desktop bugfix
release on v1.1.2. It adds no database migration; the v1.1.2 schema (version
36) is reused. The in-place upgrade preserves accounts, files, Trash,
settings, storage paths and the session secret.

| Name | Contents / status |
|---|---|
| `dumpbox-server-1.1.3.zip` | Generic Linux x86_64 server bundle; 1,076,067 bytes |
| `dumpbox-1.1.3-x86_64.AppImage` | Linux x86_64 desktop client; 92,117,496 bytes |
| `dumpbox-client_1.1.3_amd64.deb` | Debian-family desktop client; 9,281,818 bytes |
| `SHA256SUMS` | SHA-256 checksums for exactly the three binary packages above |
| `SOURCE-MANIFEST.sha256` and `SOURCE-MANIFEST.digest` | Source-tree integrity inventory |

Published SHA-256 digests (also recorded in the uploaded `SHA256SUMS`):

```text
1677ebd964f9f979a1220eb0451cc2d7ac0648284266204f5f0913e46bd24765  dumpbox-server-1.1.3.zip
f83a2bbf47e03e337cf339464a8ff08ec4607e970a1a11e766cffa0419813539  dumpbox-1.1.3-x86_64.AppImage
f78377d75fb5d0e8731d96ea8378d2f2c0750f9e30c7c591cd94ce8a25676f41  dumpbox-client_1.1.3_amd64.deb
```

The official release also includes the `SHA256SUMS` file. Verify downloads
with `sha256sum -c SHA256SUMS`. The release notes and in-place upgrade
procedure are in [RELEASE-NOTES.md](RELEASE-NOTES.md) and
[docs/UPGRADE-1.1.3.md](docs/UPGRADE-1.1.3.md).


## 1.1.2 — published assets

**Version:** 1.1.2. The release is identified by the Git tag `v1.1.2` and
published on GitHub Releases. The 1.1.2 release is a desktop update: it
publishes the Linux desktop packages (AppImage and Debian `.deb`) and their
checksum. The server is unchanged at v1.1.1; no server bundle is part of this
release, and no server upgrade is required.

| Name | Contents / status |
|---|---|
| `dumpbox-1.1.2-x86_64.AppImage` | Primary Linux x86_64 desktop client; 89,848,312 bytes; launcher name `dumpbox` |
| `dumpbox-client_1.1.2_amd64.deb` | Debian-family desktop client; 9,243,670 bytes; `Name=dumpbox` |
| `SHA256SUMS` | SHA-256 checksums for exactly the two desktop packages above |
| `SOURCE-MANIFEST.sha256` | SHA-256 inventory of the public source tree |
| `SOURCE-MANIFEST.digest` | SHA-256 digest of `SOURCE-MANIFEST.sha256` |

Published `SHA256SUMS` (exact digests of the uploaded assets):

```text
b255525129296f880a9e826a54d14e9ba81e4f7c3d27f83d02e49a4a9bf40812  dumpbox-1.1.2-x86_64.AppImage
40e07875432b5dcbd0e0f092b90ccff4ef91507f854093bab331424497f9ac12  dumpbox-client_1.1.2_amd64.deb
```

Upgrade note: install the `.deb` over an existing `dumpbox-client` package
(settings preserved) or replace the AppImage. To roll back, install the
previous package from the v1.1.0 release. The server remains at v1.1.1; the
database schema stays version 36.

## 1.1.1 — published assets

**Version:** 1.1.1. The release is identified by the Git tag `v1.1.1` and
published on GitHub Releases. The 1.1.1 release is a server update: it
publishes the generic Linux server bundle and its checksum only. The Linux
desktop packages were last built for 1.1.0 and were not rebuilt for 1.1.1;
they remain available from the 1.1.0 release and continue to connect to a
1.1.1 server. The browser client served by 1.1.1 contains the current PDF
viewer fixes.

| Name | Contents / status |
|---|---|
| `dumpbox-server-1.1.1.zip` | Generic Linux server bundle; 253 files, 1,022,894 bytes; generated from `deploy/server/build-server-zip.sh` |
| `SHA256SUMS` | SHA-256 checksum for exactly the server bundle above |
| `SOURCE-MANIFEST.sha256` | SHA-256 inventory of the public source tree |
| `SOURCE-MANIFEST.digest` | SHA-256 digest of `SOURCE-MANIFEST.sha256` |

Published `SHA256SUMS` (exact digest of the uploaded asset):

```text
91d8664f99a3b6aaf0870a87457f5da1db5dbf025204196927e589ccc2e83370  dumpbox-server-1.1.1.zip
```

Upgrade note: v1.0.0 and v1.1.0 installations upgrade in place with
`./upgrade.sh` or the documented in-place procedure. The database schema
remains version 36; 1.1.1 adds no migration. The SMB virtual filename view is
enabled by `DUMPBOX_SMB_VIRTUAL_NAMES=1` with `DUMPBOX_SMB_VIEW_ROOT` on the
same filesystem as storage; existing environment variables, bind mounts,
users, files, Trash and settings are preserved.

## 1.1.0 — published assets

**Version:** 1.1.0. The release is identified by the Git tag `v1.1.0` and
published on GitHub Releases. The three binary packages below were built from
the tagged source, verified (integrity, version, checksums) and uploaded as
release assets; `SHA256SUMS` contains their exact SHA-256 digests.

| Name | Contents / status |
|---|---|
| `dumpbox-server-1.1.0.zip` | Generic Linux server bundle; generated from `deploy/server/build-server-zip.sh` |
| `DumpBox-1.1.0-x86_64.AppImage` | Primary Linux desktop client, built from the candidate native/Tauri source |
| `dumpbox-client_1.1.0_amd64.deb` | Additional Debian-family desktop package, rebuilt from the candidate source |
| `SHA256SUMS` | Combined SHA-256 checksums for exactly the three binary packages above |
| `SOURCE-MANIFEST.sha256` | SHA-256 inventory of the public source tree |
| `SOURCE-MANIFEST.digest` | SHA-256 digest of `SOURCE-MANIFEST.sha256` |

Upgrade note: v1.0.0 installations upgrade in place via `./upgrade.sh`; the script migrates the legacy default image tag to v1.1.0 automatically and keeps the previous image for rollback.

Published `SHA256SUMS` (exact digests of the uploaded assets):

```text
b67180b7e0f6397fc89505fe0c25ec46760344d7a3fbb61f9262523cd40a54b8  DumpBox-1.1.0-x86_64.AppImage
5544f03f1c37df75c529745b23f973f6cf9bd4d6fcfda4cc2ccaf880040e0de7  dumpbox-client_1.1.0_amd64.deb
948b53839d3fd23f16b9b555eb2374c81368912a5dd0b483c6b34a2557448161  dumpbox-server-1.1.0.zip
```

## 1.0.0 release manifest (published 2026-11-30)

# DumpBox 1.0.0 release manifest

**Version:** 1.0.0. The public release is identified by the Git tag `v1.0.0`.

## Intended public assets

| Name | Contents / status |
|---|---|
| `dumpbox-server-1.0.0.zip` | Generic Linux server bundle; generated from `deploy/server/build-server-zip.sh` |
| `DumpBox-1.0.0-x86_64.AppImage` | Primary Linux desktop client, built from this candidate's native/Tauri source; provenance in `docs/reference/CLIENT-PROVENANCE.md` |
| `dumpbox-client_1.0.0_amd64.deb` | Additional Debian-family desktop package, rebuilt from this candidate source; provenance in `docs/reference/CLIENT-PROVENANCE.md` |
| `SHA256SUMS` | Combined SHA-256 checksums for exactly the three binary packages above |
| `SOURCE-MANIFEST.sha256` | SHA-256 inventory of the public source tree, including `deploy/desktop/` integration sources; excludes generated manifests, checksums and release binaries |
| `SOURCE-MANIFEST.digest` | SHA-256 digest of `SOURCE-MANIFEST.sha256` |

Desktop integration helpers (`dumpbox.desktop`, `dumpbox-icon.png`,
`integrate-desktop.sh`, `unintegrate-desktop.sh`) are source files under
`deploy/desktop/`, not separate release assets. Their checksums are recorded in
`SOURCE-MANIFEST.sha256`.

## Source and verification

The public source snapshot contains backend, frontend, native Rust/Tauri
source, deployment files, user documentation, license texts and release
metadata. It is licensed under MIT; the former GPL-3.0-only dependency and
`error@4.4.0` attribution gap were resolved before release. Third-party
licences and the evidence are recorded in `docs/THIRD-PARTY-NOTICES.md` and
`docs/LICENSE-DECISION.md`.

The public source snapshot is maintained in
`https://github.com/vaidantkukreja0934/dumpbox`; the release commit is tagged
`v1.0.0`. `docs/reference/CLIENT-PROVENANCE.md` records how the client packages
were built; no binary packages are present in this source tree. The built
AppImage, `.deb` and server ZIP were inspected and their checksums verified
from the published assets. Byte-for-byte reproducibility and clean-host install
tests are not claimed.

The public `SHA256SUMS` asset is generated from `release/SHA256SUMS` and covers
exactly the three binary packages. Verify them before use with:

```sh
sha256sum -c SHA256SUMS
```

The public source repository is
`https://github.com/vaidantkukreja0934/dumpbox` under owner
`vaidantkukreja0934`. The official 1.0.0 release is published at
`https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0`.
