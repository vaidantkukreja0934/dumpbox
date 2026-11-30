# DumpBox downloads

DumpBox 1.0.0 is **published**. The official release page contains the supported
Linux server bundle, the optional Linux desktop clients and the checksum file:

[Open the official DumpBox 1.0.0 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0)

## Published files

| File | What it is |
| --- | --- |
| [`dumpbox-server-1.0.0.zip`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.0.0/dumpbox-server-1.0.0.zip) | Supported generic Linux x86_64 server bundle with the guided Docker Compose installer |
| [`DumpBox-1.0.0-x86_64.AppImage`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.0.0/DumpBox-1.0.0-x86_64.AppImage) | Primary Linux x86_64 desktop client |
| [`dumpbox-client_1.0.0_amd64.deb`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.0.0/dumpbox-client_1.0.0_amd64.deb) | Additional Debian-family Linux desktop client |
| [`SHA256SUMS`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.0.0/SHA256SUMS) | SHA-256 checksums for the three binary packages above |

The AppImage and `.deb` are desktop clients; neither hosts files or replaces
the server. The server bundle is the canonical installation route.

RPM, Flatpak and Arch packages, native macOS/Windows clients and native mobile
apps are **not included** in 1.0.0.

## Which install route should I use?

- **Server:** use the `dumpbox-server-1.0.0.zip` Docker/Compose bundle. Follow
  [Server installation](SERVER-INSTALL.md).
- **Linux desktop client:** use the AppImage (primary) or `.deb` (Debian-family
  systems). See [Desktop client installation](CLIENT-INSTALL.md).
- **Phone or tablet:** use the responsive web interface in a browser. There is
  no native mobile application in 1.0.0.

GitHub also provides automatically generated source archives for the tag.
Those archives are source snapshots, not the supported guided server installer.

## Verify downloads

Download all three binary packages and `SHA256SUMS` into the same directory.
Before installing, run:

```sh
sha256sum -c SHA256SUMS
```

The output should report `OK` for each package. If any checksum fails, discard
that download and fetch it again. Do not install a package whose checksum does
not match.

## Source code and licence

The source code is available at
[github.com/vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox)
and is licensed under MIT. See the root [LICENSE](../LICENSE), the
[third-party notices](THIRD-PARTY-NOTICES.md) and the
[official release notes](../RELEASE-NOTES.md).
