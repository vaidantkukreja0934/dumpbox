# Installation reference — manual source install (developers)

> **This is a developer reference, not the supported new-user install.** For
> ordinary users the supported path is the guided Docker/Compose ZIP bundle —
> see [Server installation](SERVER-INSTALL.md). The procedure below installs
> dumpbox from source with Node/npm and a systemd user unit; it is kept for
> contributors and advanced operators who need a non-Docker deployment.

This document describes the manual source installation. Application code and persistent
data are separate concerns, but by default **both live under the install
directory**: `$APP_DIR/data` holds the SQLite database, settings and migration
backups, and `$APP_DIR/storage` holds managed files (`active`, `trash`,
`rooms`). They can be relocated with `DUMPBOX_DATA_DIR` /
`DUMPBOX_STORAGE_DIR`, which is recommended for production. Reinstalling or
repairing the application must preserve these directories (see UPGRADE.md).

## Requirements

| Dependency | Minimum | Notes |
| --- | --- | --- |
| Node.js | 20.19+ or 22.12+ | Native binaries (`better-sqlite3`) require a matching toolchain; use the distro package or official NodeSource builds |
| npm | ships with Node.js | used only during installation |
| systemd (user session) | any modern distro | optional but recommended for auto-start |

`install.sh` performs a **SELF-CONTAINED, non-destructive** install:

- It refuses to run when the destination or a service file already exists —
  nothing is overwritten, and you can re-run against a fresh directory.
- It extracts the release archive, installs backend and frontend dependencies
  (`npm ci`), and builds the production frontend.
- It registers a **user** systemd unit (`~/.config/systemd/user/dumpbox.service`)
  and enables/starts it.
- Storage/data defaults: the app's data directory inside the install dir
  (`$APP_DIR/data`) and its storage directory (`$APP_DIR/storage`). To move
  them, set `DUMPBOX_DATA_DIR` and `DUMPBOX_STORAGE_DIR` **when running
  `install.sh`** as well as in the service unit — the installer writes the
  one-time marker into the configured directories and adds matching
  `Environment=` lines to the unit. If you edit the unit later, re-run
  `node scripts/mark-fresh-install.js --data-dir DIR --storage-dir DIR` before
  first boot. The marker (`.dumpbox-initialize`) authorises exactly one
  initialisation; dumpbox creates the database and storage tree only on the
  first successful boot, then consumes the marker.
  After that, a missing database or storage tree is a hard error and must be
  restored from backup.

## Node.js provisioning

If `node` is missing or too old, `install.sh` prints distribution-specific
install guidance. In short:

- **Debian/Ubuntu/Mint:** older releases ship Node <20. Follow the official
  NodeSource setup for 22.x, then `sudo apt-get install -y nodejs`.
- **Fedora:** `sudo dnf install -y nodejs npm`.
- **Arch:** `sudo pacman -S --needed nodejs npm`.
- **openSUSE:** `sudo zypper install -y nodejs npm`.
- **Alpine:** `sudo apk add nodejs npm`.
- Anything else: consult https://nodejs.org for current packages.

## Quick start (Linux)

```bash
bash scripts/build-release.sh      # produces dumpbox-project.tar.gz
bash install.sh                    # installs to $HOME/dumpbox
# Follow the on-screen instructions; open http://127.0.0.1:3070/dumpbox/
```

Useful environment switches:

| Variable | Effect |
| --- | --- |
| `DUMPBOX_INSTALL_DIR` | install destination (must be absolute, no spaces) |
| `DUMPBOX_SKIP_SERVICE=1` | install files only; no systemd unit (tests) |
| `DUMPBOX_INSTALL_SKIP_START=1` | create+enable unit but do not start it |
| `DUMPBOX_INSTALL_LINGER=1` | also run `loginctl enable-linger "$USER"` |
| `DUMPBOX_INSTALL_SMB=1` | after install, elevate and run `scripts/setup-smb.sh` to install Samba/packages and generate shares (see `docs/SMB-INSTALLATION.md`) |

### Starting at boot (linger)

The user service starts **at login** by default. For unattended reboots
(headless/always-on hosts), enable linger once:

```bash
loginctl enable-linger "$USER"
```

This keeps the user session alive after logout/reboot so the service starts
automatically. Revert with `loginctl disable-linger "$USER"`.

## Container deployment

See `docs/DOCKER.md` for build, volumes, health, and the **host-side SMB
companion model**: the container deliberately does not run Samba; the host
runs the `smbd` integration (helper + active storage mounts) and shares the
same storage namespace. Container-native SMB is not supported.

## Reinstall / repair

Never delete an installation directory before establishing where the database
and storage tree actually live.

1. Stop the service: `systemctl --user stop dumpbox.service`.
2. Read the active unit and confirm the resolved paths:

   ```bash
   systemctl --user cat dumpbox.service
   # DUMPBOX_DATA_DIR / DUMPBOX_STORAGE_DIR, if present, are authoritative.
   # If absent, the defaults are $APP_DIR/data and $APP_DIR/storage.
   ```

3. Take a backup of both directories — see
   `docs/BACKUP-RESTORE.md`.
4. If data/storage are **inside** the install directory, copy them to a safe
   location first; if they are external, leave them untouched.
5. Install the new release into a **new** directory and point the unit at the
   preserved data/storage (see `docs/UPGRADE.md`). Do **not** run
   `rm -rf "$HOME/dumpbox"` against a default installation: that command
   deletes the database and all user files.

## Safe uninstall

Uninstalling removes application code only. Preserve persistent data:

```bash
systemctl --user stop dumpbox.service
systemctl --user disable --now dumpbox.service
rm -f "$HOME/.config/systemd/user/dumpbox.service"
systemctl --user daemon-reload
# Keep $HOME/dumpbox/data and $HOME/dumpbox/storage, or the external
# DUMPBOX_DATA_DIR / DUMPBOX_STORAGE_DIR paths, unless you intentionally
# want to destroy user data. Delete only the application files you created.
```

To retain data for a later reinstall, move the whole application directory to
an archive name (for example `mv "$HOME/dumpbox" "$HOME/dumpbox.saved"`)
instead of deleting it.
