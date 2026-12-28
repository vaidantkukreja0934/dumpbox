<!-- markdownlint-disable MD033 -->
<div align="center">

<h1 align="center"><img src="assets/dumpbox-icon.svg" alt="dumpbox logo" width="48" height="48" align="absmiddle"> dumpbox</h1>

### ☁️ Your private cloud. Your files. Your rules.

**Private cloud storage that runs on your own Linux machine.**

Store, organise, access and share your files from anywhere you choose — with your data staying on storage you control.

<p>
  <a href="https://github.com/vaidantkukreja0934/dumpbox/releases/latest"><img src="https://img.shields.io/github/v/release/vaidantkukreja0934/dumpbox?label=release&color=blue" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/vaidantkukreja0934/dumpbox?label=license" alt="MIT License"></a>
  <a href="https://github.com/vaidantkukreja0934/dumpbox/stargazers"><img src="https://img.shields.io/github/stars/vaidantkukreja0934/dumpbox?style=flat&label=stars" alt="GitHub stars"></a>
</p>

<p>
  <a href="https://github.com/vaidantkukreja0934/dumpbox/releases/latest">⬇️ Download dumpbox</a>
  &nbsp; · &nbsp;
  <a href="docs/INDEX.md">📚 Read the guides</a>
  &nbsp; · &nbsp;
  <a href="#-get-started">🚀 Get started</a>
</p>

<br>

<img src="assets/screenshots/files-workspace.png" alt="dumpbox private cloud showing files, folders and previews" width="940">

<sub>Your own cloud storage — open it in a browser on your computer, phone or tablet.</sub>

</div>

---

## 🌤️ A cloud that belongs to you

Your photos, documents and personal files deserve a home you control.

**dumpbox** brings private cloud storage to a Linux machine you own. Run your own server, choose where your files are stored, and access them through a browser on your devices. No third-party cloud account is needed to hold your library.

Think of it as your own little cloud: ready for everyday files, sharing, receiving uploads, notes and more.

## ✨ Everything in one place

<table>
<tr>
<td width="50%" valign="top">

### 📁 Your files, beautifully organised

Upload files and folders, preview content, search, sort, move and copy. Switch between grid and list views, filter by media type, download ZIPs and recover deleted items from Trash.

</td>
<td width="50%" valign="top">

### 🔗 Sharing with control

Share files and folders using links. Add a password, choose an expiry, limit downloads, create one-time links and revoke access when you want.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 📥 Receive files from anyone

Universal Drop lets guests send files without an account. Uploads wait for your approval before joining your library. Drop Rooms provide temporary spaces for collecting files from a group.

</td>
<td width="50%" valign="top">

### ⚡ Send files device to device

LocalDrop connects two browsers for direct file transfer using WebRTC. dumpbox handles connection signalling; the file data travels between the browsers.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 📝 Notes that stay with your cloud

Save thoughts, links and lists. Organise them with notebooks, tags, pinning and search. Secret notes are visually masked, but are not encrypted at rest.

</td>
<td width="50%" valign="top">

### 🛠️ Your own server controls

Manage accounts, roles, storage quotas, backups, restores, services and network sharing from Server Admin. Connect network drives with WebDAV; SMB is supported with manual Samba setup on the host.

</td>
</tr>
</table>

## 🖼️ Take a look around

### 📂 Your personal file library

<p align="center">
  <img src="assets/screenshots/files-workspace.png" alt="dumpbox file library" width="900">
</p>

### 🔐 Share a file your way

<p align="center">
  <img src="assets/screenshots/sharing-links.png" alt="dumpbox share links and access controls" width="900">
</p>

### 📤 Let people send files to you

<p align="center">
  <img src="assets/screenshots/universal-drop.png" alt="dumpbox Universal Drop receiving interface" width="900">
  <sub>The screenshot shows the interface; a public receiving endpoint must be configured separately.</sub>
</p>

### 🔄 Transfer directly between browsers

<p align="center">
  <img src="assets/screenshots/local-drop.png" alt="dumpbox LocalDrop transfer interface" width="560">
</p>

### 🗒️ Keep your notes close

<p align="center">
  <img src="assets/screenshots/notes.png" alt="dumpbox Notes" width="900">
</p>

### 🎨 Make it feel like yours

Choose from built-in themes, including Liquid Glass, Obsidian and Temporal, with light and dark appearances.

<p align="center">
  <img src="assets/screenshots/appearance-liquid-glass.png" alt="dumpbox Liquid Glass appearance settings" width="420">
  &nbsp;
  <img src="assets/screenshots/appearance-obsidian.png" alt="dumpbox Obsidian appearance settings" width="420">
</p>

### 🧭 Manage the server

<p align="center">
  <img src="assets/screenshots/server-admin-accounts.png" alt="dumpbox Server Admin accounts and quotas" width="900">
</p>

## 🌍 Your cloud, across your devices

- 💻 **Desktop browser** — access your files through the web interface.
- 📱 **Phone and tablet** — use the responsive browser interface; no native mobile app is included.
- 🖥️ **Linux desktop app** — an optional app that connects to your existing dumpbox server.
- 🗂️ **Network drives** — connect using WebDAV; SMB is available after you configure Samba on the host, with human-readable filenames in the share.

One server holds your data. Your browser and desktop app connect to that same server.

## 🚀 Get started

The current release is **v1.1.4**, a source-level maintenance release with no new binaries. The downloadable server and desktop packages remain v1.1.3.

**You'll need:**
- Linux x86_64
- Docker Engine 24 or newer
- Docker Compose v2
- Around 2 GB of free disk space for the image build, plus room for your files and backups

**Install in a few steps:**

1. Open the [dumpbox releases page](https://github.com/vaidantkukreja0934/dumpbox/releases/latest).
2. Download `dumpbox-server-1.1.3.zip` and `SHA256SUMS` (the current published binaries are v1.1.3; v1.1.4 is source-only).
3. Follow the [server installation guide](docs/SERVER-INSTALL.md) to verify the download and run the guided installer.
4. Open the local address printed by the installer in a browser on the server machine and create your owner account.

The installer binds the server to `127.0.0.1` and does not open a LAN port. For access from other devices, configure HTTPS through a reverse proxy or use a VPN. **Never expose plain HTTP to the internet.** Read the [remote access guide](docs/REMOTE-ACCESS.md) before connecting from outside the machine.

The optional Linux desktop app is published as an AppImage and a Debian `.deb` package. See the [desktop client guide](docs/CLIENT-INSTALL.md).

## 📦 Downloads & platform support

| Package | Published version |
| --- | --- |
| Linux x86_64 server bundle | ✅ v1.1.3 |
| Linux x86_64 desktop AppImage | ✅ v1.1.3 |
| Debian-family desktop `.deb` | ✅ v1.1.3 |
| RPM, Flatpak, Arch packages | Not included |
| Native Android, macOS or Windows app | Not included — use the browser |

The published binaries are v1.1.3, a bugfix release on v1.1.2 (WebDAV deletion,
first-download metadata, folder Trash and SMB size-recording fixes; no
schema migration). The desktop packages remain compatible with the v1.1.2
server; the v1.1.3 desktop bundles carry the current PDF viewer fixes,
including fullscreen with an expanded-view fallback. Both desktop packages
require WebKitGTK 4.1 and GTK 3 system libraries. The AppImage does not bundle
the complete system web engine. Check [platform support](docs/PLATFORM-SUPPORT.md) for details.

The current release tag is **v1.1.4**, a source-level maintenance release that
includes session management, ZIP download deduplication, documentation updates
and CI security auditing. It publishes no new server or desktop binaries —
existing v1.1.3 installations continue running without changes, and no forced
reinstall, database migration or storage move is required.

## 🔒 Your data. Your responsibility.

dumpbox is self-hosted. Your files, database and backups stay on the storage you choose. The application has no analytics or telemetry, and user accounts are local to your server.

A few important things to know:

- **No encryption at rest.** Files, notes, database contents, staged uploads and backups are plaintext on disk. Use host or full-disk encryption if you need it.
- **Secure remote access is your setup.** Use HTTPS through a reverse proxy or a VPN. Do not publish raw HTTP.
- **LocalDrop uses WebRTC.** File data travels between browsers; the client uses a public STUN service for address discovery.
- **Updates are manual.** There is no automatic updater.
- **SMB requires host setup.** dumpbox does not install or configure Samba automatically.

Please read [Security & privacy](docs/SECURITY-AND-PRIVACY.md) and [Known limitations](docs/KNOWN-LIMITATIONS.md) before exposing a server or storing important data.

## 📚 Explore more

The [documentation index](docs/INDEX.md) contains the complete guides.

- 🧰 [Features](docs/FEATURES.md) · [First run](docs/FIRST-RUN.md) · [Server installation](docs/SERVER-INSTALL.md)
- 🌐 [Browser and mobile access](docs/BROWSER-AND-MOBILE.md) · [Remote access](docs/REMOTE-ACCESS.md)
- 🔌 [WebDAV](docs/WEBDAV.md) · [SMB setup](docs/SMB-INSTALLATION.md)
- 📥 [Universal Drop and Drop Rooms](docs/UNIVERSAL-DROP.md) · [Backup and restore](docs/BACKUP-RESTORE.md)
- 🩺 [Troubleshooting](docs/TROUBLESHOOTING.md) · [FAQ](docs/FAQ.md)
- 📋 [Release notes](RELEASE-NOTES.md) · [Acceptance record](docs/MANUAL-ACCEPTANCE-PLAN.md)

## 🤝 Contribute

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md) before getting involved.

## 🖼️ Preview and format support

The web interface provides in-app previews: images (JPEG, PNG, GIF, WebP, BMP,
TIFF, SVG, HEIC/HEIF, AVIF, ICO), PDFs (built-in PDF.js viewer with page
navigation, zoom, fit-width and download — rendered inside DumpBox, no external
service), video (MP4, WebM, MOV and more where the browser has a codec) and audio
(MP3, WAV, FLAC, OGG, Opus, M4A, AAC and more). Other formats (documents,
archives, unknown binaries) are offered as downloads. PDFs open in-app for both
private files and public share links; uploaded PDFs and images are detected from
their actual file content even when clients report `application/octet-stream`.

## 📄 Licence

dumpbox is open source under the [MIT License](LICENSE). Third-party dependencies retain their own licences; see [Third-party notices](docs/THIRD-PARTY-NOTICES.md).

For security issues, please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

---

<div align="center">

**☁️ Your files. Your server. Your control.**

Made for people who want a cloud of their own.

</div>
