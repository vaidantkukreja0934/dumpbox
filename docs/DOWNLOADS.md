# DumpBox downloads

DumpBox 1.0.0 is prepared but the official release is **not yet published**.
The public source repository is
[github.com/vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox).
Release assets are prepared locally; no public release URL or downloadable
binary should be assumed until the 1.0.0 release is published.

## Files for a release

Each release is expected to include:

| File | What it is |
| --- | --- |
| `dumpbox-server-1.0.0.zip` | Generic Linux server bundle, including the guided installer |
| `DumpBox-1.0.0-x86_64.AppImage` | **Primary Linux desktop client** — single-file app for most distributions, built from included source |
| `dumpbox-client_1.0.0_amd64.deb` | Additional Debian-family desktop package, built from included source |
| `SHA256SUMS` | Checksums for the release assets |
| `RELEASE-MANIFEST.md` | Release contents and verification status |

Additional client formats (RPM, Flatpak, Arch) are **planned, not released**.
Do not expect to find them yet.

## Which install route should I use?

- **Server:** the `dumpbox-server-<version>.zip` Docker/Compose bundle is the
  canonical, supported 1.0.0 server distribution. Follow
  [Server installation](SERVER-INSTALL.md).
- **Desktop client:** the AppImage (primary) or `.deb` (additional) installs a
  separate desktop app that connects to your server. See
  [Desktop client installation](CLIENT-INSTALL.md).
- **Alternative:** the `dumpbox-project.tar.gz` source archive can be installed
  as a user systemd service on a host with Node.js; it is an alternative to the
  Docker bundle, not a separate product. See [Installation](INSTALLATION.md).

## Verify a download

After downloading, check the checksum on the same computer you will install on:

```sh
sha256sum -c SHA256SUMS
```

The output should say `OK` for each file. If it does not, discard the download
and try again. Never install a package whose checksum does not match.

## Source code

The source code is licensed under MIT and the public repository is
[github.com/vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox).
The official 1.0.0 release has not been published, so treat the prepared assets
as a release candidate rather than a public download.

## Release notes

See [RELEASE-NOTES.md](../RELEASE-NOTES.md) and [CHANGELOG.md](../CHANGELOG.md).
