# DumpBox downloads

DumpBox 1.1.1 is **published**. The official release page contains the supported
Linux server bundle and the checksum file:

[Open the official DumpBox 1.1.1 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.1.1)

## Published files

| File | What it is |
| --- | --- |
| [`dumpbox-server-1.1.1.zip`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.1/dumpbox-server-1.1.1.zip) | Supported generic Linux x86_64 server bundle with the guided Docker Compose installer |
| [`SHA256SUMS`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.1/SHA256SUMS) | SHA-256 checksum for the server bundle |

The 1.1.1 release is a server update: SMB virtual filenames, the SMB deletion
lifecycle, WebDAV display names and the PDF viewer fixes are all delivered by
the server. The browser client is served by the server, so it updates with it.

## Desktop clients

The Linux desktop clients were last published with 1.1.0 and have not been
rebuilt for 1.1.1. They continue to connect to a 1.1.1 server, but their bundled
web interface does not contain the 1.1.1 PDF viewer changes. Use the browser
client if you need those changes, or wait for a later desktop package.

- [`DumpBox-1.1.0-x86_64.AppImage`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.0/DumpBox-1.1.0-x86_64.AppImage) — primary Linux x86_64 desktop client
- [`dumpbox-client_1.1.0_amd64.deb`](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.0/dumpbox-client_1.1.0_amd64.deb) — Debian-family Linux desktop client
- [`SHA256SUMS` (1.1.0)](https://github.com/vaidantkukreja0934/dumpbox/releases/download/v1.1.0/SHA256SUMS) — checksums for those packages

RPM, Flatpak and Arch packages, native macOS/Windows clients and native mobile
apps are **not included**.

## Which install route should I use?

- **Server:** use the `dumpbox-server-1.1.1.zip` Docker/Compose bundle. Follow
  [Server installation](SERVER-INSTALL.md).
- **Linux desktop client:** use the 1.1.0 AppImage (primary) or `.deb`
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
