# DumpBox downloads

DumpBox 1.0.0 is prepared for publication but is not yet available from a
public release page. No repository owner or release URL has been assigned.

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

The UmbrelOS app is distributed through the Umbrel App Store once submitted and
accepted; until then only a prepared template exists in the source tree.

## Verify a download

After downloading, check the checksum on the same computer you will install on:

```sh
sha256sum -c SHA256SUMS
```

The output should say `OK` for each file. If it does not, discard the download
and try again. Never install a package whose checksum does not match.

## Source code

The source code is licensed under MIT. The public repository has not yet
been created. Do not infer a repository URL or treat this prepared candidate as
a published release.

## Release notes

See [RELEASE-NOTES.md](../RELEASE-NOTES.md) and [CHANGELOG.md](../CHANGELOG.md).
