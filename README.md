<!-- markdownlint-disable MD033 -->
<div align="center">

# DumpBox

**A private file workspace you host yourself.**

One server. Many clients. Your files stay on your storage.

[Overview](docs/OVERVIEW.md) · [Features](docs/FEATURES.md) · [Documentation](docs/INDEX.md) · [Downloads](docs/DOWNLOADS.md) · [Contributing](CONTRIBUTING.md)

</div>

---

![DumpBox architecture](assets/architecture-diagram.svg)

*Diagram of the product architecture. Product artwork is in [assets/](assets/);
it is original vector illustration, not a product screenshot.*

## Who is this for?

DumpBox is for people who want a private place for their files without relying
on a cloud company. You run one **server** on a Linux machine you control, then
reach it from a **browser** on any device — or from the optional **desktop
client** if you prefer an app window to a browser tab. It suits a household, a
small team or anyone who wants to keep files on their own disks.

There is no DumpBox cloud, no third-party account and no telemetry. Your files
live on storage you choose and control.

> **Before you rely on it:** DumpBox does not encrypt data at rest and has no
> automatic update channel. The desktop client launch was checked only in the
> available Linux environment, not on clean Fedora/Arch/Pop!_OS machines.
> See [Known limitations](docs/KNOWN-LIMITATIONS.md).

## Server, browser and client — how they fit

| | **DumpBox server** | **browser at `/dumpbox/`** | **DumpBox client** |
| --- | --- | --- | --- |
| What it is | The place files live | The main interface | A desktop window onto the server |
| Where it runs | One Linux machine, always on | Any modern browser/device | Each person's desktop |
| Installs or starts a server? | It *is* the server | No | **Never** |
| Needs Docker? | Yes (generic Linux bundle) | No | No |
| First-run setup | Hosts it | **The only way to set it up** | Connects after setup is done |

The desktop client adds **no features beyond the browser**. Install it only if
you prefer a native window. Both talk to the same server and the same data. See
[Overview & architecture](docs/OVERVIEW.md).

```
   desktop client        browser / phone
        |                      |
        +-------- HTTPS -------+
                    |
             +------v-------+
             | DumpBox server|
             | files + DB   |
             +--------------+
```

## Features

- Files and folders: upload, browse, search, sort, move, copy, rename, ZIP
  download, Trash and restore.
- Sharing: password-protected and expiring links, notes with guest gates, and
  **Drop Rooms** / **Universal Drop** for account-free receiving (off by
  default; must be enabled deliberately and exposed only over HTTPS).
- WebDAV network-drive access with device tokens, rich-text notes, several
  light/dark themes, and a responsive browser interface for phones and tablets.
- Per-user storage quotas and a web **Server Console** for administration.
- Backups with SHA-256 manifests and non-destructive upgrades/rollback.

Full list: [Features](docs/FEATURES.md). Passwords are hashed with bcrypt,
sessions use HttpOnly cookies, and setup is restricted to a local browser. See
[Security & privacy](docs/SECURITY-AND-PRIVACY.md).

## Installation choices

| Goal | Guide |
| --- | --- |
| Run the server on generic Linux with Docker | [Server installation](docs/SERVER-INSTALL.md) |
| Install the desktop client (AppImage on most Linux desktops) | [Client installation](docs/CLIENT-INSTALL.md) |
| Reach it from another device | [Remote access](docs/REMOTE-ACCESS.md) |
| Run it on UmbrelOS (prepared, **not device-tested**) | [UmbrelOS installation](docs/UMBREL-INSTALL.md) |

Quick start (generic Linux server — download the server ZIP first):

```sh
unzip dumpbox-server-1.0.0.zip
cd dumpbox-server-1.0.0
./install.sh
```

Then open the URL it prints in a browser **on the server machine** and create
the owner account. See [First run](docs/FIRST-RUN.md).

## Downloads

Release assets are prepared but not published. No public repository has been
assigned, so no release URL is provided:

- `dumpbox-server-1.0.0.zip` — generic Linux server bundle
- `DumpBox-1.0.0-x86_64.AppImage` — primary Linux desktop client (single file)
- `dumpbox-client_1.0.0_amd64.deb` — additional Debian-family desktop package
- `SHA256SUMS` — verify before installing (`sha256sum -c SHA256SUMS`)

RPM, Flatpak and Arch packages are **planned, not released**. The UmbrelOS app
is prepared but not submitted or device-tested. See
[Downloads](docs/DOWNLOADS.md).

## Supported platforms and limitations

- **Server:** generic Linux x86_64 with Docker Engine 24+ / Compose v2.
  UmbrelOS package template prepared but not device-verified.
- **Client:** the primary download is a Linux x86_64 AppImage built from the
  included source, with an additional `.deb` package. Launch was checked only
  in the available Linux environment, not on clean Fedora/Arch/Pop!_OS
  machines. RPM/Flatpak/Arch packages are not built yet.
  No native mobile app — use the browser.
- **Not implemented:** encryption at rest, automatic updates, built-in remote
  access setup. SMB host integration is not configured by DumpBox.

See [Platform support](docs/PLATFORM-SUPPORT.md) and
[Known limitations](docs/KNOWN-LIMITATIONS.md).

## Documentation

The full manual starts at [docs/INDEX.md](docs/INDEX.md). Highlights:
[first run](docs/FIRST-RUN.md) · [remote access](docs/REMOTE-ACCESS.md) ·
[storage](docs/STORAGE.md) · [backup & restore](docs/BACKUP-RESTORE.md) ·
[updates & rollback](docs/UPDATES-AND-ROLLBACK.md) ·
[troubleshooting](docs/TROUBLESHOOTING.md) ·
[security & privacy](docs/SECURITY-AND-PRIVACY.md) · [FAQ](docs/FAQ.md).

## Security

Do not open a public issue for a security defect. Use GitHub's **private
vulnerability reporting** on this repository, or follow
[SECURITY.md](SECURITY.md). Include the affected version, reproduction steps
and impact, and never include real credentials or personal data.

## License and contribution

DumpBox is licensed under the **MIT License**
([LICENSE](LICENSE)). Third-party dependencies keep their own licences — see
[Third-party notices](docs/THIRD-PARTY-NOTICES.md).

Contributions are welcome; read [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md) first. Use **DumpBox** for the product
name; preserve lowercase technical identifiers such as `dumpbox`,
`dumpbox-client` and `DUMPBOX_*` for compatibility.
