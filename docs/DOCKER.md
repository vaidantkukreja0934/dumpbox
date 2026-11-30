# Container reference (advanced)

> **Reference only.** The supported new-user install is the guided
> Docker/Compose ZIP bundle — see [Server installation](SERVER-INSTALL.md).
> This page documents the portable `docker-compose.example.yml` flow for
> advanced operators. Note that the example uses a **published loopback bridge
> port**, which differs from the supported bundle's host networking; first-run
> setup and login require a genuine loopback client, so use it as written and
> never publish `3070:3070` to all interfaces.

dumpbox ships with a portable Docker build. It runs the same backend and web
client as the supported installation, with persistent volumes for the database
and managed storage.

## Requirements

- Docker Engine 24+ (or another OCI runtime that supports multi-stage builds,
  `HEALTHCHECK`, `VOLUME` and `USER`).
- A recent `node` base image is used; the frontend is built inside the image,
  so the build stage needs network access to the npm registry.

## Build and run

```bash
cp docker-compose.example.yml docker-compose.yml
# Edit docker-compose.yml: replace the non-deployable placeholder with a long
# random value (`openssl rand -base64 48`). Placeholder secrets are rejected.
# The example publishes only to 127.0.0.1; see "Remote access" below.
docker compose up -d --build
```

- Web client: <http://127.0.0.1:3070/dumpbox/> (first run: create the
  administrator via the setup screen).
- Persistent data: `./dumpbox-data` (SQLite database, settings, migration
  backups) and `./dumpbox-storage` (managed files: active, trash, rooms).
- The container runs as an unprivileged `dumpbox` user. `/data` and `/storage`
  must be writable by that user (the compose example creates them as root
  bind mounts; on hosts with SELinux/AppArmor, allow container write access to
  the bind mounts).
- The entrypoint (`tools/docker-entrypoint.sh`) verifies both volumes exist and
  are writable before starting. On a genuinely new volume pair (no database and
  no marker) it creates the one-time `.dumpbox-initialize` marker; the server
  creates the database and storage tree on first boot and consumes the marker.
  If a volume is reused, a missing database or storage tree is a hard error and
  must be restored from backup. The entrypoint then `exec`s the server so
  `SIGTERM` performs the same graceful shutdown as the desktop service.

## Remote access and TLS

The example publishes `127.0.0.1:3070:3070`: the application is reachable only
from the Docker host. Do not change it to `3070:3070` — that would expose the
full authenticated application on every host interface over plain HTTP.

For remote browsers, terminate TLS in front of the container (a reverse proxy
or Tailscale Serve) and forward to `127.0.0.1:3070`. Set
`DUMPBOX_COOKIE_SECURE=1` in the environment whenever the browser-facing URL is
HTTPS. WebDAV device tokens are sent with HTTP Basic authentication, so WebDAV
must only be used over HTTPS in any remote deployment; plain HTTP is not
secure. Direct loopback HTTP remains available for local administration.

The image defaults to loopback binding (`HOST=127.0.0.1`,
`DUMPBOX_ALLOW_WILDCARD_BIND=0`), so it is safe by default. The bundled server
Compose stack uses host networking with the same loopback bind. The root
`docker-compose.example.yml` uses bridge networking instead: it opts into
container-wide binding with `HOST=0.0.0.0` and
`DUMPBOX_ALLOW_WILDCARD_BIND=1`, while publishing only to the host's loopback
address (`127.0.0.1:3070:3070`). Never change that publication to `3070:3070`;
the only reason wildcard binding is acceptable there is the host-loopback
publish and the container boundary.

## Limitations

- The container is a self-contained deployment. It does **not** provide the
  SMB server or kernel project quotas (those are host-level integrations and
  remain host-gated). WebDAV, website, Drop Rooms and LocalDrop all work.
- **Host-side SMB companion model (supported topology):** run dumpbox in the
  container with its storage on a host volume, and run Samba on the host
  (approved helper + generated config) pointing at that same storage. This
  keeps one storage namespace and one set of file permissions. The container
  never starts `smbd` and never owns host user accounts; do not attempt SMB
  integration inside the container.
- The public Drop Room gateway (`backend/public-drop.js`) is a separate process
  and is not started inside this image. If you need `/r/:code` public room
  pages, run it as an additional service configured with
  `DUMPBOX_PUBLIC_DROP_UPSTREAM=http://dumpbox:3070` and publish its port.
- The `dumpbox` service manages itself; `DUMPBOX_SYSTEMD_UNIT` is ignored
  inside the container (host-adapter selects the `docker` profile).
- Upgrades: stop the container, back up `./dumpbox-data`, rebuild with the new
  image, start. Migrations run automatically on boot.

## Health

`docker compose ps` shows health via the built-in `HEALTHCHECK` (calls
`/api/v1/session`).

## External build procedure

Building the image needs several hundred MB of free disk and network access to
the npm registry. On a machine with adequate free disk:

```bash
docker build -t dumpbox:local .
docker compose up -d
```

Then verify: `docker compose ps` shows `healthy`; the web client loads at the
published port; a first-run setup completes; a file upload survives a
`docker compose restart` (persistent volumes intact). Record these results
before claiming the container image is verified.
