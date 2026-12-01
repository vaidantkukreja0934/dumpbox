# Server installation (generic Linux, Docker/Compose)

This is the **supported** way to install the dumpbox server on one Linux
machine that will stay on. It uses a guided ZIP bundle and Docker Compose. The
desktop client is a completely separate app, installed only if you want a
desktop window — see [Desktop client installation](CLIENT-INSTALL.md).

## Before you start

- A Linux x86_64 machine with Docker Engine 24+ and Compose v2. If Docker is not
  installed, follow the official
  [Docker Engine installation guide](https://docs.docker.com/engine/install/)
  for your distribution, then add your user to the `docker` group and verify
  with `docker info`.
- About 2 GB free disk for the image build, plus room for your files and
  backups. Check with `df -h` first.
- Two directories chosen by you: one for **data** (database, settings) and one
  for **storage** (your files). The installer creates them if needed and
  refuses to overwrite an existing configuration.
- Permission to run Docker (your user in the `docker` group). The installer does
  **not** ask for root or change your firewall.
- For **restore/recovery**, the host must also have the `sqlite3` command
  (for example `sudo apt install sqlite3`). The installer never installs host
  packages; restore checks for `sqlite3` and explains what to do if missing.

## Install

1. Download `dumpbox-server-<version>.zip` and its checksum file from the
   [downloads page](DOWNLOADS.md), then verify:

   ```sh
   sha256sum -c SHA256SUMS
   ```

2. Unzip and change into the folder:

   ```sh
   mkdir dumpbox-server-1.1.0
   unzip dumpbox-server-1.1.0.zip -d dumpbox-server-1.1.0
   cd dumpbox-server-1.1.0
   ```

   The archive contains files at its root; it does not create its own folder.

3. Run the guided installer from inside that folder:

   ```sh
   ./install.sh
   ```

   It checks your system, asks where to keep data and storage, generates a
   random session secret, writes a private `.env` file (mode 0600), builds the
   server image and starts the server. It prints the first-run URL when done.

4. Open the printed URL (normally `http://127.0.0.1:3070/dumpbox/`) in a
   browser **on the server machine** and create the owner account. For a
   headless machine see [Browser and mobile access](BROWSER-AND-MOBILE.md).
   See also [First run](FIRST-RUN.md).

The server binds only to `127.0.0.1`. Nothing is exposed to your local network
by this bundle. To reach it from other devices you must set up HTTPS or a VPN —
see [Remote access](REMOTE-ACCESS.md). Do not change the bind address or publish
a plain HTTP port.

## Daily operations

Run these from the **same server bundle folder**:

| Task | Command |
| --- | --- |
| See status | `./status.sh status` |
| Start / stop / restart | `./status.sh start` / `stop` / `restart` |
| View logs | `./status.sh logs` |
| Health diagnostics | `./doctor.sh` |
| Back up | `./backup.sh` |
| Update | `./upgrade.sh` (download the new ZIP first; see below) |
| Restore | `./restore.sh --archive <file> [--data-dir <dir>] [--storage-dir <dir>]` |
| Uninstall (keeps your files) | `./uninstall.sh` |

See [Backup and restore](BACKUP-RESTORE.md),
[Updates and rollback](UPDATES-AND-ROLLBACK.md) and
[Uninstallation](UNINSTALL.md) for details.

## Optional services

The server can also run anonymous Drop Room pages and the Universal Drop
receiver. These are **off by default** and must be enabled deliberately with
Compose profiles:

```sh
docker compose --profile public --profile receiver up -d
```

Only expose these publicly through HTTPS or a tunnel; see
[Remote access](REMOTE-ACCESS.md) and [Drop Rooms](UNIVERSAL-DROP.md).

## Other installation methods

The repository also contains a **manual, source-level install** (Node/npm and a
systemd user unit) intended for developers. It is not the supported path for
new users; see [Installation reference](INSTALLATION.md) and
[Docker reference](DOCKER.md) if you need it.

## If something goes wrong

Run `./doctor.sh` first. It reports container status, health and logs without
printing secrets. Common fixes are in [Troubleshooting](TROUBLESHOOTING.md).
