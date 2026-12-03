# dumpbox server (Linux / Docker)

This bundle installs the **dumpbox server** only. The desktop dumpbox client is a
separate application and does not install or configure a server. The existing web
interface is served by the server at `/dumpbox/`.

## Requirements

- Linux x86_64 host with Docker Engine 24+ and Docker Compose v2.
- About 2 GB free disk space for the image build plus space for your files.
- A writable directory for persistent data and a separate one for user files.

## Install

```sh
mkdir dumpbox-server-1.1.1
unzip dumpbox-server-1.1.1.zip -d dumpbox-server-1.1.1
cd dumpbox-server-1.1.1
./install.sh
```

The ZIP has no enclosing directory; extraction must go into a folder you create.

The installer asks where to keep the database/configuration and where to keep
user files, generates a strong session secret, writes `.env` with mode `0600`,
builds the pinned image, starts the server and waits for the health check.

No elevated privileges are requested. If you choose a directory your account
cannot write, the installer stops with an explanation; choose another path or
fix that directory's ownership yourself.

The image build uses host networking by default because Docker's bridge network
can stall npm registry access on fresh Linux hosts; each `npm ci` is also
time-limited and retried. If a build fails, `.env` and your directories are
kept and re-running `./install.sh` resumes the installation instead of asking
for the paths again. To use bridge networking for the build, set
`DUMPBOX_BUILD_NETWORK=bridge` in `.env` before re-running.

## First-run setup (guided)

Open the address printed by the installer, normally:

    http://127.0.0.1:3070/dumpbox/

The page offers **Create your account**. Choose a username and a strong
password. Initial account creation is deliberately restricted to the loopback
address; for remote first-run access, use an SSH tunnel or a local console.
After the account exists, sign in and upload a test file to confirm storage.

The container uses Linux host networking and binds only `127.0.0.1`; no port is
published on a LAN interface. This keeps setup and login genuine loopback
requests, which dumpbox requires. For remote browsers, put a TLS reverse proxy
on the host in front of that loopback port and set `DUMPBOX_COOKIE_SECURE=1` in
`.env` before restarting. WebDAV credentials travel in HTTP Basic headers and
must only be used over HTTPS. Host networking is Linux-only; use a bridge-mode
Compose deployment and a TLS proxy on non-Linux Docker hosts.

## Everyday commands

| Command | Purpose |
| --- | --- |
| `./status.sh` | Container status |
| `./status.sh restart` | Restart the server |
| `./status.sh logs --tail 100` | Recent logs |
| `./doctor.sh` | Config, directories, health and endpoint checks |
| `./backup.sh` | Consistent backup of config, database and files |
| `./restore.sh --archive FILE` | Restore into empty target directories |
| `./upgrade.sh` | Back up, rebuild, deploy, health-check, auto-rollback |
| `./uninstall.sh` | Remove containers/config but keep user data |

Backups go to `~/dumpbox-server-backups` unless `DUMPBOX_BACKUP_DIR` is set.
Archives contain the generated secret and must be stored privately.

## Optional services

The server container is enough for the website, files, notes, shares, WebDAV,
Drop Rooms and Local Drop. Two optional gateway processes can be enabled:

```sh
docker compose --env-file .env --profile public --profile receiver up -d
```

- `public-drop` publishes public Drop Room pages on `127.0.0.1:3071`.
- `receiver` publishes the Universal Drop receiving endpoint on `127.0.0.1:3073`.

Publish either one through a TLS tunnel/reverse proxy only; never expose the
main server port publicly over plain HTTP.

## Data layout and safety

Application files stay in the extracted directory. Persistent state lives in
the two directories chosen during install:

- data directory: SQLite database, settings, sessions, migration backups;
- storage directory: active files, trash, upload staging and room files.

Upgrade, uninstall and restore never delete those directories. `restore.sh
--replace` moves existing directories aside with a timestamp instead of
overwriting them.

## Known limits

Container deployment does not configure host Samba or kernel project quotas.
WebDAV, website, uploads, cleanup workers and application permissions work
normally. A host-side Samba companion can share the same storage directory if
file sharing is required.
