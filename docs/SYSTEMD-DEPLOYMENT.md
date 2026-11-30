# dumpbox – systemd deployment guide

Generic lifecycle notes for running the dumpbox server under systemd. No
machine-specific host, network or identity values appear here; replace the
placeholders with your environment at deploy time.

## Install the service unit

A ready-to-edit unit is shipped at `deploy/systemd/dumpbox.service.example`.
Choose the scope that matches your deployment:

* **User service** (single-user machine): `~/.config/systemd/user/`
* **System service** (multi-user or container host): `/etc/systemd/system/`

Copy the example to the right location. Put the session secret in a separate
mode-0600 environment file (the example uses `/etc/dumpbox.env`) and edit
`EnvironmentFile=` to point at it. Never put `DUMPBOX_SESSION_SECRET=` directly
in the unit: unit contents are often included in diagnostics and bug reports.
Keep the other `Environment=` lines for data dir, storage dir, host and port;
then:

```sh
# user scope
systemctl --user daemon-reload
systemctl --user enable --now dumpbox.service

# system scope (as root or via sudo)
systemctl daemon-reload
systemctl enable --now dumpbox.service
```

`install.sh` generates the same minimal user unit automatically during a
standard source install (unless `DUMPBOX_SKIP_SERVICE=1` is set, which is used
by isolated installations and tests). It writes the generated secret to
`<install-dir>/.env` with mode 0600 and the unit uses `EnvironmentFile=` to read
it, so the secret never appears in the unit contents.

## Lifecycle

| Action | Command (user scope) |
|---|---|
| Start | `systemctl --user start dumpbox.service` |
| Stop | `systemctl --user stop dumpbox.service` |
| Restart | `systemctl --user restart dumpbox.service` |
| Status | `systemctl --user status dumpbox.service` |
| Logs | `journalctl --user -u dumpbox.service -f` |
| Disable | `systemctl --user disable --now dumpbox.service` |

For a system service, drop `--user` and run as root/`sudo`.

## Directories and permissions

The server writes to two persistent locations (defaults, overridable):

* Data (SQLite, settings, session store): `DUMPBOX_DATA_DIR`, default `<project>/data`
* Stored files: `DUMPBOX_STORAGE_DIR`, default `<project>/storage`

`<project>` is the directory you run DumpBox from; the package bundle and
`.env.example` show `/var/lib/dumpbox/data` and `/var/lib/dumpbox/storage` as
optional example overrides. Both directories must be owned by the user/group
the unit runs as. Storage is created lazily, but the top-level directory must
exist and be writable before start.

## Secrets

* `DUMPBOX_SESSION_SECRET` must be a long, random, unique value (minimum 32
  chars); generate with `openssl rand -base64 48`. If unset, the server
  creates `data/.session-secret` with mode 0600.
* Keep the secret out of the repository and out of process listings where
  possible; set it in the unit or the service-manager environment.

## Backups and recovery

Backups are created from the running server (`/api/admin/backup` or the admin
console). They bundle the DB, settings, and stored files, and are the
recommended way to move or restore an installation. See:
`docs/BACKUP-RESTORE.md`.

## Upgrades

1. Stop the service (`systemctl --user stop dumpbox.service`).
2. Replace the application files (e.g. install the new release archive into a
   fresh directory, or update the existing checkout).
3. Reinstall dependencies if the package layout changed (`npm ci --omit=dev`).
4. Start the service; migrations run automatically at boot (`backend/core/migrations.js`).
5. Verify with the health endpoint `GET /api/v1/session` (200) and the admin console.

The data and storage directories are never touched by an upgrade; keep them in
place across upgrades.

## Isolation (system scope, optional but recommended)

For a system service, add these hardening lines (see the example unit):

```
User=dumpbox
Group=dumpbox
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
ReadWritePaths=/var/lib/dumpbox/data /var/lib/dumpbox/storage
```

## Container deployments

The Docker image ships its own entrypoint (`tools/docker-entrypoint.sh`) and
health check; see `docs/DOCKER.md` and `docker-compose.example.yml`.
