<!-- markdownlint-disable MD033 -->
<div align="center">

# DumpBox

### Your own file workspace, on your own machine.

Keep your files on storage you control, open them from any browser,
and share or receive files without handing them to someone else's servers.

[What it does](#what-you-can-do-with-dumpbox) ·
[Every device](#one-server-your-workspace-everywhere) ·
[Get started](#getting-started) ·
[Platforms](#platform-support) ·
[Security](#security-and-privacy) ·
[Limitations](#current-limitations)

<br>

<img src="assets/screenshots/files-workspace.png" alt="The DumpBox Files workspace with folders, images and a PDF, plus search and sorting controls" width="900">

<sub>The Files workspace, shown in the desktop client. The same interface runs in a browser.</sub>

</div>

> **Release status:** DumpBox 1.0.0 is published. Download the Linux server bundle and desktop clients from the [official GitHub release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0), and verify package checksums before installation. See [Downloads](#downloads).

---

## In a nutshell

DumpBox is a **self-hosted file workspace**. You run one server on a Linux machine you own, your files stay on that machine's storage, and you use it through a browser on your computer, phone or tablet.

| | |
| --- | --- |
| **You run it** | On your own Linux x86_64 machine, with Docker. |
| **You keep the files** | In data and storage directories you choose and control. |
| **You use it anywhere** | In a browser, or in the optional Linux desktop client. |
| **You share and receive** | From your library or your device, using expiring links, receiving links and temporary rooms. |

## A better way to manage your files

Files tend to end up everywhere: a laptop, a phone, a few cloud accounts, an old USB stick. DumpBox gives them one home that you run yourself.

Install it on a home server, a spare PC or a small box under the desk, then open it in a browser like any other website. You get folders, search, previews, notes and sharing, but the machine and the storage underneath are yours.

DumpBox may suit you if you want to decide where your files live, have a Linux machine available, and are comfortable running a Docker Compose application. It is not meant for everyone, and the [limitations](#current-limitations) are listed plainly below.

## What you can do with DumpBox

### Organise your files

Upload files and folders, create and rename folders, search by name, and switch between grid and list views. Sort by size or date, and use the Photos, Videos, Audio and Documents shortcuts to jump straight to a kind of file. Rename, move and copy files, or download a folder as a ZIP. A Trash keeps file and folder deletions recoverable, and a storage meter shows how much space you have used.

<p align="center">
  <img src="assets/screenshots/files-workspace.png" alt="DumpBox Files view in grid layout with quick filters and a storage meter" width="820"><br>
  <sub><b>Files.</b> Folders, previews, search, sorting and quick filters in one place.</sub>
</p>

### Share files, from DumpBox or from your device

You can share a file or folder that already lives in your DumpBox library. You can also share files from the device you are holding: pick them with the file selector, upload them into your library first, then create a link. This works the same way in the browser and in the optional desktop client.

You stay in control of each link. Set an expiry, add a password, limit the number of downloads, make the link one-time use, and see its access details at a glance. A QR code makes it easy to open the link on a phone, and you can revoke a link at any time.

<p align="center">
  <img src="assets/screenshots/sharing-links.png" alt="The Shares page with expiry, download count and access settings for a share link" width="820"><br>
  <sub><b>Shares.</b> Expiry, download count and access in one view. Link and QR code are hidden in this screenshot.</sub>
</p>

### Receive files from anyone

With **Universal Drop**, someone can send you files from any browser. They do not need an account or a DumpBox install. You create a receiving link with its own expiry and size limits; anything sent to it waits in a holding area until you accept it into your library. The receiving link does not open your library to the sender.

Public receiving requires an HTTPS address that you configure yourself; a local receiving session can also be used on a trusted private network. Universal Drop is off by default and must be enabled deliberately.

This is a different workflow from [Drop Rooms](#collect-files-with-drop-rooms): a sender gets one private link and never joins a shared room, and the sender page is isolated from the rest of DumpBox.

<p align="center">
  <img src="assets/screenshots/universal-drop.png" alt="Universal Drop with an active receiving link, expiry timer and size limits" width="820"><br>
  <sub><b>Universal Drop.</b> An expiring receiving link with per-file and session limits. Link and QR code are hidden here. The “receiving is online” banner illustrates the UI's tunnel state; no public endpoint was enabled or tested while building this source tree (see [Universal Drop status](docs/UNIVERSAL-DROP.md#status-in-this-source-tree)).</sub>
</p>

### Send files with LocalDrop

LocalDrop moves files directly between two browsers over WebRTC: DumpBox relays only the signalling, and the file bytes travel browser to browser. Both people join with a six-character code, and both browsers must be WebRTC-capable and able to reach your DumpBox signalling server. The shipped browser client uses a public STUN server for address discovery; STUN does not carry file data. Administrators can configure TURN relays, which the server exposes through `/api/local/config`, but the shipped browser client does not yet consume that configuration: TURN relaying is a server-side capability, not an active client path in 1.0.0.

<p align="center">
  <img src="assets/screenshots/local-drop.png" alt="LocalDrop with a Create transfer room button and a six-character code field" width="400"><br>
  <sub><b>LocalDrop.</b> Create a transfer room and share the six-character code.</sub>
</p>

### Collect files with Drop Rooms

Drop Rooms are temporary spaces you create from your DumpBox account. You share a room code or link, and guests do not need a DumpBox account to drop files. Uploads are stored on your server, not peer-to-peer, and the room and its files are removed when it expires. Rooms can last 1 hour, 6 hours, 24 hours or 7 days. Unlike Universal Drop, there is no per-sender receiving link and no quarantine-and-accept step.

<p align="center">
  <img src="assets/screenshots/drop-rooms.png" alt="Drop Rooms with options to create a temporary room or join one by code" width="400"><br>
  <sub><b>Drop Rooms.</b> Create a temporary room or join one by code.</sub>
</p>

### Keep notes next to your files

Notes is a quick place to capture a thought, a link, a list or a secret, then tidy it later. There is an inbox for unfiled notes, pinning, notebooks, tags, and search across titles, text and tags, plus Secrets and Links filters.

Secret values are hidden on screen, but they are **not encrypted**: notes are stored as plain text on your server. Treat them like any other file on that machine.

<p align="center">
  <img src="assets/screenshots/notes.png" alt="The Notes page with a quick-capture box and filters for Inbox, Pinned, Secrets and Links" width="820"><br>
  <sub><b>Notes.</b> Capture first, organise later.</sub>
</p>

### Make it feel like yours

Choose from three themes — Liquid Glass, Obsidian and Temporal — and use system, dark or light mode with an accent colour of your choice. You can also adjust palettes, materials, shapes and layout. Your appearance settings are saved per account.

<p align="center">
  <img src="assets/screenshots/appearance-liquid-glass.png" alt="Appearance settings with the Liquid Glass theme selected" width="400">
  &nbsp;
  <img src="assets/screenshots/appearance-obsidian.png" alt="Appearance settings with the Obsidian theme selected" width="400"><br>
  <sub><b>Appearance.</b> Liquid Glass (left) and Obsidian (right).</sub>
</p>

### Run it for more than one person

In **Server Admin**, administrators create accounts, assign one of two roles (User or Administrator), set a per-account storage quota, and enable or disable access. The same area covers storage, network sharing, services, activity, backups and maintenance. Fine-grained user permissions are not part of the server yet.

For network drives, WebDAV is provided at `/dumpbox/webdav/` with device tokens you create in the web interface. SMB support exists too, but it requires you to run DumpBox's host-side setup script and provision Samba yourself; DumpBox does not configure SMB automatically.

<p align="center">
  <img src="assets/screenshots/server-admin-accounts.png" alt="Server Admin accounts page showing roles and a per-account storage quota" width="820"><br>
  <sub><b>Server Admin.</b> Accounts, roles and storage quotas.</sub>
</p>

### Which sharing tool should I use?

| I want to... | Use |
| --- | --- |
| Give someone a file from my library, or from the device I am using | **Shares** |
| Let someone send me files, no account needed | **Universal Drop** |
| Move a file between two of my devices quickly | **LocalDrop** |
| Swap files with a group for a short time | **Drop Rooms** |

## One server, your workspace everywhere

DumpBox has one server and two ways to reach it.

1. **The server** runs on your Linux machine and holds your files, notes, accounts and settings.
2. **Any modern browser** is the main way in. Open your server's address on a computer, phone or tablet and sign in.
3. **The optional desktop client** gives you DumpBox in its own window on Linux. It connects to the same server and adds no features beyond what the browser already offers.

There is no native mobile app; phones and tablets use the browser. Android phone and tablet access has been reported by the maintainer, but it is not independently verified by CI or clean-device acceptance and remains a manual check; see [Platform support](docs/PLATFORM-SUPPORT.md).

First-run setup happens in a browser on the server machine: that is where the owner account is created. The desktop client is installed later and signs in to that same server; it does not host files or create accounts.

## Getting started

**Server requirements**

- Generic Linux, x86_64
- Docker Engine 24 or newer
- Docker Compose v2
- About 2 GB of free disk for the image build, plus room for your files and backups

The supported installation is the guided Docker Compose server bundle described in [Server installation](docs/SERVER-INSTALL.md). DumpBox 1.0.0 is publicly available from the [official GitHub release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0). Follow the steps below to verify and install the published server bundle. Developer-oriented source instructions are in [Installation reference](docs/INSTALLATION.md).

1. Download `dumpbox-server-1.0.0.zip` and `SHA256SUMS` from the [official 1.0.0 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0), place them in the same directory, and verify the download on the machine that will run the server:

   ```sh
   sha256sum -c SHA256SUMS
   ```

2. Unzip the bundle and run the guided installer from inside it:

   ```sh
   mkdir dumpbox-server-1.0.0
   unzip dumpbox-server-1.0.0.zip -d dumpbox-server-1.0.0
   cd dumpbox-server-1.0.0
   ./install.sh
   ```

   The ZIP extracts its files at the top level, so unzip into a new folder
   rather than expecting a folder inside the archive.

   The installer asks where to keep data and storage, generates a private `.env` file, builds the server image and starts the server. It binds the service to `127.0.0.1` and does not open a LAN port.

3. Open the URL it prints (normally `http://127.0.0.1:3070/dumpbox/`) in a browser **on the server machine** and create the owner account. This is where first-run setup happens; the desktop client is not involved. Setup is restricted to a local browser; see [First run](docs/FIRST-RUN.md).

4. Add other people from **Server Admin → Accounts**. Registration is off by default, and each account can have its own quota.

5. For access from other devices, put a TLS reverse proxy or VPN in front of the server. Do not publish plain HTTP. See [Remote access](docs/REMOTE-ACCESS.md).

6. Set up a backup routine once real files are present; see [Backup and restore](docs/BACKUP-RESTORE.md).

The optional desktop client is installed separately from the [client installation guide](docs/CLIENT-INSTALL.md); it connects to the same server address and never starts a server or creates accounts. A manual, source-level install exists for developers in [Installation reference](docs/INSTALLATION.md), but it is not the supported path for new users.

**Image build networking.** The server bundle builds the pinned image on the Linux host. Docker's default bridge network can stall npm registry traffic on some hosts, so the installer builds with host networking by default; the running container also uses host networking and binds only `127.0.0.1`. During the build, `npm ci` has a five-minute per-attempt timeout, bounded npm fetch waits, up to three attempts for transient network errors, and clear failure output instead of hanging indefinitely. If your host requires the bridge network, set `DUMPBOX_BUILD_NETWORK=bridge` in `.env` and re-run `./install.sh`.

If the build still fails, the installer preserves `.env` and your directories: fix the cause (usually DNS or proxy access to `registry.npmjs.org`) and re-run `./install.sh` to resume without regenerating the secret. No container is started until the image build succeeds. See [Troubleshooting](docs/TROUBLESHOOTING.md) if the server does not become healthy.

## Platform support

| Component | Status |
| --- | --- |
| Server on generic Linux x86_64 (Docker Engine 24+, Compose v2) | Supported |
| Browser access on desktop, phone and tablet | Supported; no native mobile app |
| Desktop client, Linux x86_64 AppImage | Primary client format; published release asset |
| Desktop client, Debian-family `.deb` | Additional format; published release asset |
| Desktop client launch on clean Fedora, Arch and Pop!_OS installs | Not yet tested |
| Desktop client RPM, Flatpak and Arch packages | Planned, not built |
| Official 1.0.0 release and public downloads | Published at [GitHub Releases](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0) |

For current details, see [Platform support](docs/PLATFORM-SUPPORT.md) and [Downloads](docs/DOWNLOADS.md). The service is Linux-only; other deployment options and interoperability notes are in [Known limitations](docs/KNOWN-LIMITATIONS.md).

## Downloads

| Where to get DumpBox | Status |
| --- | --- |
| Source code | Public at [github.com/vaidantkukreja0934/dumpbox](https://github.com/vaidantkukreja0934/dumpbox) |
| Official 1.0.0 server ZIP, AppImage, `.deb` and checksums | [Published on GitHub Releases](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0) |
| RPM, Flatpak and Arch packages | Not included in 1.0.0 |

Download only from the [official 1.0.0 release](https://github.com/vaidantkukreja0934/dumpbox/releases/tag/v1.0.0), and verify the published `SHA256SUMS` file before installation. The supported server installer is the guided Docker Compose bundle; GitHub's automatically generated source archives are source snapshots, not installers.

## Security and privacy

- Your files, database and backups stay in the data and storage directories you choose on your own Linux host. Accounts are local to your server; DumpBox has no hosted account service or third-party sign-in.
- Accounts use bcrypt password hashes and HttpOnly, SameSite cookies that are regenerated at login. State-changing requests are checked against the request's origin.
- Share links can expire, be password-protected, limit downloads and be revoked. Universal Drop links have their own expiry and size limits, and incoming files wait for your approval.
- Device tokens control WebDAV and other device access; create and revoke them from the web interface.
- Initial setup is restricted to a browser on the server itself. Remote access is something you configure, usually with HTTPS through a reverse proxy or a VPN.
- The application has no analytics, telemetry or automatic update check. Browser and desktop clients send ordinary requests only to the DumpBox server address you configure; LocalDrop is the exception described below.

**Where data goes.** Shares, Drop Rooms and Universal Drop uploads are stored on your server; Universal Drop holds incoming files in quarantine until you accept them. LocalDrop is the exception: ordinary page and API requests go to your configured DumpBox server, but the file bytes go browser to browser over WebRTC and DumpBox relays only the signalling. The shipped browser client contacts a public STUN server for address discovery; file bytes do not pass through STUN. The server can expose configured TURN relays through `/api/local/config`, but the shipped client does not consume them in 1.0.0, so no relay carries the transfer. Remote access, tunnels and SMB are infrastructure you configure yourself.

**Encryption at rest is not implemented.** Files and notes are stored as plain text on the server's disks. How secure a deployment is depends on your host, your network and how you expose it; DumpBox does not set up secure remote access for you. See [Security and privacy](docs/SECURITY-AND-PRIVACY.md) and [Data ownership and encryption](docs/DATA-OWNERSHIP-AND-ENCRYPTION.md).

Do not report security defects in public issues. See [SECURITY.md](SECURITY.md) for the current reporting status. GitHub private vulnerability reporting has not yet been verified as enabled, and no alternate private contact is published; do not include sensitive details in public discussions.

## Current limitations

- No encryption at rest; notes marked as secrets are masked on screen but stored as plain text.
- No automatic update channel.
- No built-in remote-access setup; you configure HTTPS or a VPN yourself.
- SMB host integration is not configured automatically by DumpBox.
- No native mobile app; phones and tablets use the browser.
- Two built-in roles only; no fine-grained user permissions.
- Desktop client launch has not been tested on clean Fedora, Arch and Pop!_OS installs; RPM, Flatpak and Arch packages are not built.
- The supported Docker build can fail with `ECONNRESET` on some fresh hosts; a host-network build is a known workaround.
- The AppImage and Debian packages are unsigned; byte-for-byte reproducible builds are not claimed. Verify published downloads with `SHA256SUMS`.

## Documentation, downloads, contributing and licence

The full manual starts at [docs/INDEX.md](docs/INDEX.md). Useful next stops: [first run](docs/FIRST-RUN.md), [server installation](docs/SERVER-INSTALL.md), [client installation](docs/CLIENT-INSTALL.md), [remote access](docs/REMOTE-ACCESS.md), [storage](docs/STORAGE.md), [backup and restore](docs/BACKUP-RESTORE.md), [updates and rollback](docs/UPDATES-AND-ROLLBACK.md), [troubleshooting](docs/TROUBLESHOOTING.md), [security and privacy](docs/SECURITY-AND-PRIVACY.md) and the [FAQ](docs/FAQ.md).

The published release and available assets are described in [Downloads](docs/DOWNLOADS.md), [RELEASE-NOTES.md](RELEASE-NOTES.md) and [CHANGELOG.md](CHANGELOG.md). The [manual acceptance plan](docs/MANUAL-ACCEPTANCE-PLAN.md) records the remaining human verification to perform on the intended host and real devices.

Contributions are welcome; please read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) first.

DumpBox is licensed under the **MIT License** ([LICENSE](LICENSE)). Third-party dependencies keep their own licences; see [Third-party notices](docs/THIRD-PARTY-NOTICES.md).
