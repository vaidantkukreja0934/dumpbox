# dumpbox — Platform Support Matrix

This matrix reflects the **published release** (1.1.1 server / 1.1.2 desktop)
and is written from the source, package and acceptance evidence. A platform is
marked "supported" when it is shipped in the release and exercised in CI or
operator-confirmed acceptance; formats that are not shipped are listed as not
built, which is different from saying the application was not tested.

| Platform | Support | Install method | Service mgmt | Persistent storage | SMB integration | Host integrations |
| --- | --- | --- | --- | --- | --- | --- |
| Debian 12+ | ✅ Primary | `install.sh` (npm ci + build; optional systemd user unit) | systemd user session (linger documented) | `./data` (relocatable) | Generated Samba config + helper (host profile) | helper (root), fanotify reconciler, host storage |
| Ubuntu 22.04/24.04+ | ✅ Primary | same as Debian | same | same | same | same |
| Linux Mint (Ubuntu-based) | ✅ Primary | same | same | same | same | same |
| Fedora 40+ | 🟡 Detect | `install.sh` detects dnf; no auto-install of Samba (plan reports unsupported) | systemd user | same | host profile via helper; Samba must be preinstalled | same (apt-only auto-install is not used) |
| Arch | 🟡 Detect | same, pacman | systemd user | same | same as Fedora | same |
| openSUSE | 🟡 Detect | same, zypper | systemd user | same | same as Fedora | same |
| Alpine | 🟡 Detect | same, apk (binaries need musl-compatible better-sqlite3) | service mgmt not integrated (no systemd in container) | same | not integrated | not integrated |
| ZimaOS | ⛔ Unsupported | no artifacts | n/a | n/a | n/a | n/a |
| TrueNAS | ⛔ Unsupported | no artifacts (TrueNAS owns its SMB service; dumpbox config must stay external) | n/a | n/a | not integrated | n/a |
| Docker (any host) | ✅ Container | `docker compose up -d --build` (docs/DOCKER.md) | container (dumpbox user; graceful SIGTERM) | volumes `dumpbox-data` + `dumpbox-storage` | **host-side companion** (container has no Samba; run SMB on the host against the same storage) | helper runs on host, not in container |
| Native desktop (Tauri) | 🟡 AppImage primary; `.deb` secondary; unsigned | AppImage: `chmod +x` then run; `.deb`: `dpkg -i` (**no auto-update, no verified signing**) | app-managed (web service separate) | app data directory | via web admin on host | n/a |

## Notes

- **SMB setup:** `sudo bash ~/dumpbox/scripts/setup-smb.sh` installs the
  privileged helper and the allowlisted Samba packages via apt (Debian/Ubuntu/
  Mint), dnf (Fedora/RHEL), zypper (openSUSE), pacman (Arch) or apk (Alpine).
  It is idempotent and skips package installation when `smbd`/`testparm` exist.
  See `docs/SMB-INSTALLATION.md` for the full flow, Tailscale notes and rollback.
- **Linger:** user service starts at login unless `loginctl enable-linger`
  is enabled (documented in INSTALLATION.md).
- **Authenticity/signing:** the Debian package and native desktop bundle are
  **not signed** and there is **no automatic updater**. Authenticity is checked
  with the published `SHA256SUMS`; no signing claim is made.
- **Docker + SMB companion model:** the container intentionally does not run
  `smbd`; it can't implement host user accounts or systemd. The supported
  production topology is: dumpbox in a container *with its storage on a host
  volume*, and Samba running on the host (via the approved helper + generated
  config) pointing at that same storage. This keeps one namespace and one set
  of file permissions.
