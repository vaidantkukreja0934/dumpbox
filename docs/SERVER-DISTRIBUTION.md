# dumpbox server distribution and client compatibility

This document describes the supported deployment architecture for dumpbox 1.0.0.

## 1. Product separation (mandatory)

- **dumpbox server** runs on one central Linux machine. It owns the backend,
  SQLite database, managed files, upload staging, WebDAV, notes, shares, Drop
  Rooms and Local Drop signalling. It is installed by `deploy/server/install.sh`
  or by the UmbrelOS package template.
- **dumpbox client** is a desktop application installed independently on users'
  computers. It only connects to an existing server. The client package does
  not contain or invoke a server installer, Docker Compose file or database.
- The existing web experience remains the primary first-run interface at
  `/dumpbox/`; the native client uses the same API and accounts.

## 2. Runtime architecture

Inside the server container:

| Process | Default port | Purpose | Required? |
| --- | --- | --- | --- |
| `backend/server.js` | 3070 | Website, API, WebDAV, database, storage, maintenance jobs | yes |
| `backend/public-drop.js` | 3071 | Anonymous Drop Room pages | optional profile `public` |
| `backend/universal-drop-receiver.js` | 3073 | Universal Drop uploads | optional profile `receiver` |

All processes are Node.js 22 applications. Dependencies are installed with
`npm ci` from committed lockfiles; no OS package installation happens at
runtime. SQLite is provided by the compiled `better-sqlite3` module.

Host-managed responsibilities:

- TLS termination and reverse proxy for remote browsers and WebDAV clients.
- Host Samba/SMB integration and kernel project quotas, if used.
- Backups of the two persistent directories and the generated config.
- Firewall and Tailscale/VPN configuration.

The container never starts `smbd`, changes host users, touches host firewall
rules or installs packages into the host OS.

## 3. Persistence and configuration

| Path in container | Host path | Contents |
| --- | --- | --- |
| `/data` | chosen data directory | `dumpbox.db`, settings, sessions, migration backups |
| `/storage` | chosen storage directory | active files, trash, upload staging, room files |

Important data is never placed in the container's writable layer. The container
runs as the invoking host UID/GID; the installer creates both directories and
verifies they are writable. `.env` contains the generated session secret and is
written with mode `0600`. It lives beside the compose file, not inside the data
directory, and is included in backups.

Database migrations run automatically and idempotently on boot from the
committed migration set. A fresh volume pair receives a one-time marker that
authorises initialisation; an existing database is never silently recreated.

## 4. Security and network model

- The generic Linux Compose template uses **host networking** and binds the
  server to `127.0.0.1` on the host. This is deliberate: a published bridge
  port makes the container see the Docker gateway as the client address, and
  dumpbox correctly rejects first-run setup and login from a non-loopback HTTP
  client. Host networking keeps the browser a genuine loopback client without
  weakening that check. No port is published on a LAN interface, and the
  container is not privileged. This requires Linux (Docker Desktop host
  networking is not equivalent; use the Portainer/Umbrel bridge template and a
  TLS proxy there).
- Initial account creation (`POST /api/setup`) is restricted to loopback unless
  `DUMPBOX_ALLOW_REMOTE_SETUP=1`, which the installer never sets.
- Registration is disabled by default (`DUMPBOX_REGISTRATION_ENABLED=false`).
- Cookies are HttpOnly, SameSite=Lax and Secure when the browser-facing request
  is HTTPS. Behind a TLS proxy set `DUMPBOX_COOKIE_SECURE=1` and configure
  `DUMPBOX_TRUST_PROXY` for the proxy network so forwarded protocol headers are
  honoured.
- WebDAV Basic credentials must only be used over HTTPS. WebDAV remains
  protected by dumpbox's own device-token authentication even when an outer
  proxy whitelists the narrow WebDAV path.
- No privileged containers, Docker socket mounts or host-wide filesystem access
  are used.

## 5. Generic Linux server deployment

Supported target: Linux x86_64 with Docker Engine 24+, Compose v2 and roughly
2 GB free disk for the build plus space for user files. The Compose template
uses `network_mode: host` with loopback-only binds, so it is Linux-only and is
not equivalent on Docker Desktop for macOS/Windows. ARM64 builds are prepared
but unverified on physical hardware and require an explicit opt-in.

Workflow:

```sh
unzip dumpbox-server-1.0.0.zip
cd dumpbox-server-1.0.0
./install.sh
```

The installer checks OS/architecture, required commands, Docker daemon, disk
space and directory writability; generates the session secret; renders `.env`;
validates compose; builds the pinned image; starts the server; waits for health;
and prints the first-run URL. It explains that no elevation is requested and
never silently reuses or overwrites an existing configuration.

## 6. Upgrade, rollback, backup, restore, uninstall

- `backup.sh` briefly stops the server, archives config, database and files with
  a SHA-256 manifest, and restarts it if it was running.
- `upgrade.sh` backs up, tags the previous image, rebuilds, deploys, checks
  health and automatically restores from the backup if health fails.
- `restore.sh` verifies the archive checksum and refuses to overwrite non-empty
  targets unless `--replace` is given; `--replace` moves existing directories
  aside with a timestamp instead of deleting them.
- `uninstall.sh` removes containers, and optionally config/image, but always
  leaves user data directories intact unless the user deletes them explicitly.

## 7. UmbrelOS

`deploy/umbrel/app-template/` contains a candidate package following current
upstream repository conventions: `umbrel-app.yml` with `manifestVersion: 2`,
`storage.dataRoot: data`, bind mounts under `${APP_DATA_DIR}/data/...`, an
`app_proxy` service, a narrow WebDAV auth whitelist and a purpose-specific
derived session secret in `exports.sh`. It is **not submitted and not verified
on UmbrelOS hardware**. Blockers are listed in that template's README; the most
important are a publicly pullable multi-arch pinned/digested image and an actual
device test on umbrelOS 2.0.x for amd64 and arm64.

An interim/manual alternative is the generic server bundle deployed with
Portainer behind a TLS reverse proxy. It is not an App Store submission.

## 8. Desktop client distribution

The existing Debian package is the verified baseline. Other formats are
strategies, not claimed builds:

| Format | Status |
| --- | --- |
| Debian `.deb` | built from included source with recorded commands and checksums; clean-host installation/launch not verified |
| AppImage | candidate; requires a portable runtime build and GTK/webkit bundling |
| RPM | candidate; requires Fedora/RHEL dependency verification |
| Flatpak | candidate; needs a manifest and sandbox permissions review |
| Arch PKGBUILD | candidate; requires an Arch build environment |

The 1.0.0 Debian metadata declares `libgtk-3-0`, while newer Debian/Ubuntu
releases ship `libgtk-3-0t64`. This must be verified by dependency resolution in
an isolated environment; compatibility-sensitive package identity is not
changed without evidence.

## 9. Remaining limitations

- No encryption at rest is provided by dumpbox itself; SQLite, files, staged
  uploads and backups are plaintext. TLS protects transport only.
- Host SMB and kernel quotas are not provided inside the container.
- Physical device, UmbrelOS and multi-architecture validation remain outstanding.
