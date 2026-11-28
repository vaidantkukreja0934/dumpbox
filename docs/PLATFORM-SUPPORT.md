# System requirements and supported platforms

## Server

| Requirement | Detail |
| --- | --- |
| Operating system | Linux x86_64 (amd64). Generic Linux Docker deployment or UmbrelOS. |
| Docker | Engine 24+ and Compose v2 for the generic Linux bundle. |
| Memory | Roughly 2 GB free RAM for the server plus space for your files. |
| Disk | About 2 GB free for the image build, plus room for stored files and backups. |
| Storage | A writable data directory and a writable storage directory on the host. |
| Network | Local access works out of the box. Remote access needs a TLS reverse proxy or VPN that you configure. |

The generic Linux bundle uses Docker **host networking** bound to `127.0.0.1`.
That means it is Linux-only and is not equivalent to Docker Desktop on macOS or
Windows. Those hosts need the bridge-mode/Portainer variant with a TLS proxy;
see [Server distribution](SERVER-DISTRIBUTION.md). ARM64 server images are
prepared but have not been verified on physical hardware.

**UmbrelOS:** a package template is prepared for umbrelOS 2.0.x on amd64 and
arm64, but it is **not submitted and not device-verified**. See
[UmbrelOS installation](UMBREL-INSTALL.md).

## Desktop client

| Platform | Status |
| --- | --- |
| Linux x86_64 — AppImage | **Primary format.** Built from included source, checksum in `SHA256SUMS`; launch checked only in the available Linux environment, not on clean Fedora/Arch/Pop!_OS machines |
| Debian-family Linux (`.deb`) | Additional package, built from included source with provenance recorded; clean-host install/launch not tested |
| Fedora / openSUSE (`.rpm`) | Not built; needs an RPM builder and dependency verification |
| Flatpak | Not built; needs a manifest and sandbox permission review |
| Arch (PKGBUILD) | Not built; needs an Arch build environment |

Both Linux packages need WebKitGTK 4.1 and GTK 3 system libraries. The AppImage
bundles the application and web assets but does **not** fully bundle the system
web engine, so those libraries must exist on the target system. This is the
main genuine compatibility limit across distributions. See
[Desktop client installation](CLIENT-INSTALL.md) and
[Client provenance](reference/CLIENT-PROVENANCE.md).

## Browser and mobile

Any modern browser can use the web interface at `/dumpbox/`. Android and tablet
browser access has been checked by the maintainer on a real device. The native
client is Linux-only at this time; there is no native Android or macOS/Windows
app.

## Evidence classification

Where this documentation says something is "verified", it means one of:

- **Tested on actual host** — on the development Linux machine.
- **Tested in container / isolated environment** — a disposable server or
  extracted package, never the live installation.
- **Configuration validated only** — files checked, not run on the target.
- **Not tested** — no evidence; stated as a limitation.

We never treat a configuration check as a successful install, and we do not
claim UmbrelOS compatibility without an actual UmbrelOS device.
