# DumpBox downloads

DumpBox **1.1.3 is published**. The official release contains the Linux x86_64
server bundle, desktop AppImage, Debian `.deb`, and SHA-256 checksum file.

- [Open the official DumpBox 1.1.3 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.3)
- [Download the server bundle](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.3/dumpbox-server-1.1.3.zip)
- [Download the AppImage](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.3/dumpbox-1.1.3-x86_64.AppImage)
- [Download the Debian package](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.3/dumpbox-client_1.1.3_amd64.deb)
- [Download SHA256SUMS](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.3/SHA256SUMS)

## Published files

| File | What it is |
| --- | --- |
| `dumpbox-server-1.1.3.zip` | Guided Docker/Compose server bundle for Linux x86_64 |
| `dumpbox-1.1.3-x86_64.AppImage` | Linux x86_64 desktop client |
| `dumpbox-client_1.1.3_amd64.deb` | Debian-family Linux desktop client |
| `SHA256SUMS` | SHA-256 checksums for all three binary packages |

## Which install route should I use?

- **Server:** download the 1.1.3 server ZIP and follow
  [Server installation](SERVER-INSTALL.md). Existing servers should use the
  [v1.1.3 in-place upgrade guide](UPGRADE-1.1.3.md), not a fresh installation.
- **Linux desktop client:** use the AppImage or install the `.deb` over the
  previous package. See [Desktop client installation](CLIENT-INSTALL.md).
- **Phone or tablet:** use the responsive web interface in a browser. There is
  no native mobile application.

## Verify downloads

Download the package and `SHA256SUMS` into the same directory. Before
installing, run:

```sh
sha256sum -c SHA256SUMS
```

The output should report `OK` for each downloaded package. If a checksum
fails, discard that download and fetch it again. Do not install a package
whose checksum does not match.

## Source code and licence

The source code is available at
[github.com/vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox)
and is licensed under MIT. See the root [LICENSE](../LICENSE), the
[third-party notices](THIRD-PARTY-NOTICES.md) and the
[official release notes](../RELEASE-NOTES.md).
