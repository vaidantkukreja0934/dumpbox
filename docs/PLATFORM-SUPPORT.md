# System requirements and supported platforms

This page describes the currently published release (v1.1.1). Historical
v1.0.0 evidence is kept where relevant and labelled as such.

## Server

| Requirement | Detail |
| --- | --- |
| Operating system | Linux x86_64 (amd64), using the generic Linux Docker deployment. |
| Docker | Engine 24+ and Compose v2 for the generic Linux bundle. |
| Memory | Roughly 2 GB free RAM for the server plus space for your files. |
| Disk | About 2 GB free for the image build, plus room for stored files and backups. |
| Storage | A writable data directory and a writable storage directory on the host. |
| Network | Local access works out of the box. Remote access needs a TLS reverse proxy or VPN that you configure. |

The generic Linux bundle uses Docker **host networking** bound to `127.0.0.1`.
That means it is Linux-only and is not equivalent to Docker Desktop on macOS or
Windows. Those hosts need the portable Compose example with a loopback-published
bridge port and a TLS proxy; see [Docker reference](DOCKER.md). ARM64 server
images are prepared but are not part of the verified 1.1.1 server release; no
ARM64 claim is made.

## Desktop client

| Platform | Status |
| --- | --- |
| Linux x86_64 — AppImage | **Primary format.** Published in the 1.1.0 release (desktop package not rebuilt for 1.1.1); checksum in `SHA256SUMS`; launch checked in the available Linux environment |
| Debian-family Linux (`.deb`) | Additional published package, built from included source; declares WebKitGTK 4.1 and GTK 3 dependencies |
| Fedora / openSUSE (`.rpm`) | Not included; needs an RPM builder and dependency verification |
| Flatpak | Not included; needs a manifest and sandbox permission review |
| Arch (PKGBUILD) | Not included; needs an Arch build environment |

Both Linux packages need WebKitGTK 4.1 and GTK 3 system libraries. The AppImage
bundles the application and web assets but does **not** fully bundle the system
web engine, so those libraries must exist on the target system. This is the
main genuine compatibility limit across distributions. See
[Desktop client installation](CLIENT-INSTALL.md) and
[Client provenance](reference/CLIENT-PROVENANCE.md).

## Browser and mobile

Any modern browser can use the web interface at `/dumpbox/`. Android and tablet
browser use was completed and confirmed by the release operator for the
v1.0.0 release; it is recorded as completed in [the acceptance record](MANUAL-ACCEPTANCE-PLAN.md).
The native client is Linux-only; there is no native Android or
macOS/Windows app. No particular device model, screen size or browser version
is claimed as certified beyond that confirmation.

## Evidence classification

Where this documentation describes verification, it means one of:

- **Operator-confirmed (manual/device)** — completed and confirmed by the
  release operator (Android/tablet, Local Drop, WebDAV, backup restore,
  Universal Drop, D-1/D-2/D-3/D-7).
- **Automated CI / isolated harness** — covered by the release test suites.
- **Tested in container / isolated environment** — a disposable server, never
  the live installation.
- **Configuration validated only** — files checked, not run on the target.
- **Product limitation / optional validation** — a documented scope boundary
  or work outside the confirmed acceptance set, not an untested claim.

We never treat a configuration check as a successful install, and we do not
claim compatibility with a platform that has not been verified.
