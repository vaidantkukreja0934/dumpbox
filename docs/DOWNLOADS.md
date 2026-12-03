# DumpBox downloads

DumpBox 1.1.2 is **published**. The official release page contains the Linux
desktop packages (AppImage and Debian `.deb`) and the checksum file. The server
remains at 1.1.1 — the 1.1.2 release is a desktop update and does not require a
server upgrade.

- [Open the official DumpBox 1.1.2 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.2)
- [Open the official DumpBox 1.1.1 server release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.1)

## Published files

| File | What it is |
| --- | --- |
| [`dumpbox-1.1.2-x86_64.AppImage`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.2/dumpbox-1.1.2-x86_64.AppImage) | Primary Linux x86_64 desktop client |
| [`dumpbox-client_1.1.2_amd64.deb`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.2/dumpbox-client_1.1.2_amd64.deb) | Debian-family Linux desktop client |
| [`SHA256SUMS`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.2/SHA256SUMS) | SHA-256 checksums for the desktop packages |

The 1.1.1 server release remains the supported server bundle:
[`dumpbox-server-1.1.1.zip`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.1/dumpbox-server-1.1.1.zip)
with its own `SHA256SUMS`.

## Desktop clients

The Linux desktop clients are published with 1.1.2. They connect to a 1.1.1
server (or any compatible server) and bundle the current web interface,
including the PDF viewer fullscreen fix with its expanded-view fallback. The
launcher appears in the application menu as `dumpbox` (lowercase).

RPM, Flatpak and Arch packages, native macOS/Windows clients and native mobile
apps are **not included**.

## Which install route should I use?

- **Server:** use the `dumpbox-server-1.1.1.zip` Docker/Compose bundle. Follow
  [Server installation](SERVER-INSTALL.md).
- **Linux desktop client:** use the 1.1.2 AppImage (primary) or `.deb`
  (Debian-family systems). See [Desktop client installation](CLIENT-INSTALL.md).
- **Phone or tablet:** use the responsive web interface in a browser. There is
  no native mobile application.

GitHub also provides automatically generated source archives for the tag.
Those archives are source snapshots, not the supported guided server installer.

## Verify downloads

Download the server bundle and `SHA256SUMS` into the same directory. Before
installing, run:

```sh
sha256sum -c SHA256SUMS
```

The output should report `OK`. If the checksum fails, discard that download and
fetch it again. Do not install a package whose checksum does not match.

## Source code and licence

The source code is available at
[github.com/vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox)
and is licensed under MIT. See the root [LICENSE](../LICENSE), the
[third-party notices](THIRD-PARTY-NOTICES.md) and the
[official release notes](../RELEASE-NOTES.md).
