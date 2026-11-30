<!-- markdownlint-disable MD033 -->
<div align="center">

<img src="assets/dumpbox-wordmark.png" alt="dumpbox" width="240">

<h2>Your files. Your server. Your control.</h2>

<p>A private file workspace you run on your own Linux machine.<br>
Keep your files on storage you control, then reach them from a browser or the optional desktop app.</p>

<p>
  <a href="https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0"><img src="https://img.shields.io/github/v/release/vaidantkukreja0934/dumpbox?label=latest%20release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/vaidantkukreja0934/dumpbox" alt="MIT License"></a>
</p>

<p>
  <a href="#get-started">Get started</a> ·
  <a href="docs/INDEX.md">Documentation</a> ·
  <a href="https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0">Downloads</a> ·
  <a href="#security--important-limitations">Security</a>
</p>

<br>

<img src="assets/screenshots/files-workspace.png" alt="dumpbox file workspace showing folders, files, previews and search" width="920">

<sub>Your files in one place — available in a browser on your computer, phone or tablet.</sub>

</div>

---

## One home for your files

dumpbox is a **self-hosted file workspace**. Install one server on a Linux machine you own, choose where its data and files live, and open your workspace through a web browser.

Use it to organise files, share with people, receive uploads, keep notes and manage storage — without moving your library to someone else's cloud.

## What you can do

### Keep files organised

Upload files and folders, browse previews, search, sort, move and copy items. Grid and list views, quick media filters, ZIP downloads and a recoverable Trash make everyday file management straightforward.

### Share files on your terms

Create links for files and folders in your library. Add a password, set an expiry, limit downloads, make a link one-time use or revoke it whenever you need to.

<p align="center">
  <img src="assets/screenshots/sharing-links.png" alt="dumpbox share links and access controls" width="820">
</p>

### Receive files without giving guests an account

- **Universal Drop** gives someone a private receiving link. Their uploads wait for your approval before entering your library. Public receiving is optional and requires an HTTPS address that you configure.
- **Drop Rooms** are temporary spaces where guests can upload using a room link or code. Room files are stored on your server and removed when the room expires.

<p align="center">
  <img src="assets/screenshots/universal-drop.png" alt="dumpbox Universal Drop receiving session" width="820"><br>
  <sub>The screenshot illustrates the interface; it is not evidence that a public receiving endpoint is configured.</sub>
</p>

### Move files between browsers

**LocalDrop** lets two browsers send files directly to each other using WebRTC. dumpbox handles the connection signalling; file data travels between the browsers.

<p align="center">
  <img src="assets/screenshots/local-drop.png" alt="dumpbox LocalDrop transfer screen" width="480">
</p>

### Keep notes alongside your files

Capture notes, links and lists, then organise them with notebooks, tags, pinning and search. Secret notes are visually masked, but are not encrypted at rest.

<p align="center">
  <img src="assets/screenshots/notes.png" alt="dumpbox Notes workspace" width="820">
</p>

### Manage your server

The web-based Server Admin area lets administrators manage accounts, roles, storage quotas, backups, services and network sharing. WebDAV is available for connecting network drives. SMB is supported, but Samba setup on the host is a manual administrator task.

<p align="center">
  <img src="assets/screenshots/server-admin-accounts.png" alt="dumpbox Server Admin accounts and storage quotas" width="820">
</p>

## One server. Your devices.

- **Browser:** the main way to use dumpbox on desktop, phone and tablet.
- **Linux desktop app:** an optional app window that connects to the same server and files.
- **Network drives:** connect with WebDAV; SMB is available after you configure Samba on the host.

There is no native mobile app. Phones and tablets use the browser. The desktop app does not host files or create the server — your Linux machine does.

## Get started

The supported installation is the guided Docker Compose bundle for **Linux x86_64**.

**You will need:**
- Linux x86_64
- Docker Engine 24 or newer and Docker Compose v2
- Around 2 GB of free disk space for the image build, plus room for your files and backups

1. Open the [dumpbox 1.0.0 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0).
2. Download the server ZIP and checksum file.
3. Follow the [server installation guide](docs/SERVER-INSTALL.md) to verify the download and run the guided installer.
4. Open the local address printed by the installer in a browser **on the server machine** and create the owner account.

The installer binds the server to `127.0.0.1`; it does not open a LAN port. To use dumpbox from other devices, configure HTTPS through a reverse proxy or use a VPN. **Do not expose plain HTTP to the internet.** See [Remote access](docs/REMOTE-ACCESS.md).

The optional Linux desktop app is available as an AppImage and a Debian `.deb` package. See the [desktop client installation guide](docs/CLIENT-INSTALL.md).

## Downloads and platform support

| Download | Availability in 1.0.0 |
| --- | --- |
| Linux x86_64 server bundle | Published |
| Linux x86_64 desktop AppImage | Published — primary format |
| Debian-family desktop `.deb` | Published |
| RPM, Flatpak and Arch packages | Not included |
| Native Android, macOS or Windows app | Not included; use the browser |

Both desktop packages require WebKitGTK 4.1 and GTK 3 system libraries. The AppImage does not bundle the complete system web engine. For exact requirements and verification scope, see [Platform support](docs/PLATFORM-SUPPORT.md).

## Security & important limitations

dumpbox is self-hosted: your files, database and backups stay on the storage you choose. The application has no analytics or telemetry, and user accounts are local to your server.

A few important things to know before installing:

- **No encryption at rest.** Files, notes, database contents, staged uploads and backups are plaintext on disk. Use host or full-disk encryption if you need it.
- **You configure remote access.** Use HTTPS through a reverse proxy or a VPN, keep the server private, and never publish raw HTTP.
- **LocalDrop uses WebRTC.** File data travels browser to browser; the client uses a public STUN service for address discovery.
- **No automatic updater.** Updates are installed manually.
- **SMB needs host setup.** dumpbox does not automatically install or configure Samba.

Read [Security & privacy](docs/SECURITY-AND-PRIVACY.md) and [Known limitations](docs/KNOWN-LIMITATIONS.md) before exposing a server or storing important data.

## Explore the documentation

The [documentation index](docs/INDEX.md) is the full manual. Start with the guide that matches what you want to do:

- [Features](docs/FEATURES.md) · [First run](docs/FIRST-RUN.md) · [Server installation](docs/SERVER-INSTALL.md)
- [Browser and mobile access](docs/BROWSER-AND-MOBILE.md) · [Desktop client installation](docs/CLIENT-INSTALL.md)
- [WebDAV](docs/WEBDAV.md) · [SMB setup](docs/SMB-INSTALLATION.md) · [Universal Drop and Drop Rooms](docs/UNIVERSAL-DROP.md)
- [Backup and restore](docs/BACKUP-RESTORE.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [FAQ](docs/FAQ.md)
- [Downloads](docs/DOWNLOADS.md) · [Release notes](RELEASE-NOTES.md) · [Acceptance record](docs/MANUAL-ACCEPTANCE-PLAN.md)

## Contributing and licence

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) before opening a contribution.

dumpbox is licensed under the [MIT License](LICENSE). Third-party dependencies retain their own licences; see [Third-party notices](docs/THIRD-PARTY-NOTICES.md).

For security issues, do not open a public issue. Follow the instructions in [SECURITY.md](SECURITY.md).
