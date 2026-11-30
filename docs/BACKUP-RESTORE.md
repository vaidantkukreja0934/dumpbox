# Backup and restore

Your files are only as safe as your backups. Set up a routine before trusting
dumpbox with anything important.

> **Two different backup systems exist.** Use the one that matches how you
> installed dumpbox. They are **not interchangeable**:
>
> | | **Server ZIP / Compose install** | **Manual source install** |
> | --- | --- | --- |
> | Create | `./backup.sh` (in the server bundle folder) | Server Console → Storage → Backups (a `.zip` download) |
> | Restore | `./restore.sh --archive <file>` | Server Console → Storage → Backups → Restore |
> | Archive format | `.tar.gz` with `env`, `docker-compose.yml`, data and storage directories | `.zip` with `manifest.json`, `data/` and `storage/` |
> | Session secret | **Excluded** by design | **Excluded** by design |
> | Restores onto | An existing install; `--replace` keeps the old data aside | A fresh or freshly reset install |
>
> Keep each archive with the install type that produced it. Do not try to
> restore a Console ZIP with `restore.sh`, or a CLI `.tar.gz` through the
> Console.

## What the CLI backup (`./backup.sh`) contains

The server bundle's `backup.sh` copies:

- the private `.env` configuration with the **session secret removed**, so a
  portable backup cannot mint sessions for the server it came from;
- the Docker Compose file and a `restore-info` file;
- the SQLite database and settings from the **data directory**;
- all files from the **storage directory**.

It writes a SHA-256 manifest, stops the server while the archive is created so
the database and files are consistent, and restarts it afterwards if it was
running. Archives are created with mode 0600. On restore, the local install's
secret is preserved; on a fresh host a new random secret is generated. Existing
browser sessions therefore stay valid when restoring over the same install, but
must be re-established after a clean-host restore. Store archives privately
because they still contain user files and configuration.

## What the Server Console backup contains

The Console backup (`admin-settings.js`) deliberately **excludes** the session
signing secret, because a backup must not be able to mint sessions for the
server it came from. It contains the database, server settings and stored
files, and verifies every entry with a SHA-256 `manifest.json`. It is intended
for recovery onto a fresh install, not for cloning a running server.

## Making a CLI backup

From the server bundle folder:

```sh
./backup.sh
```

Copy the resulting archive to **another physical device or location** — a
backup on the same disk is not protection against disk failure. Verify it with
the accompanying checksum file:

```sh
sha256sum -c <archive>.sha256
```

## Restoring a CLI backup

```sh
./restore.sh --archive <archive-file> --data-dir <data-dir> --storage-dir <storage-dir>
```

The data/storage arguments are optional when the bundle's `.env` exists; the
script reads them from it. The restore script verifies the checksum first. It
refuses to overwrite non-empty target directories unless you pass `--replace`.
With `--replace`, it **moves** the existing directories aside with a timestamp
instead of deleting them, so you can still recover the previous state. It also
restores the `.env` and Compose file if they are missing. If there is no local
`.env`, it generates a fresh session secret. After restoring, start the server
and run `./doctor.sh`.

The restore host must have the `sqlite3` command installed. Restore validates
SQLite integrity and foreign-key consistency before changing live paths and
again after commit. It stages both directory trees, keeps replaced trees in
`*.pre-restore-*` directories, and restores configuration and directory swaps
on a failed commit. If rollback itself reports an error, leave the service
stopped and use the printed recovery paths before starting it again.

## Restoring a Console backup

See [Restoring a Console backup](#restoring-a-console-backup) above. In short:
set up a fresh dumpbox, complete first-run setup, then upload the `.zip` in
Server Console → Storage → Backups → Restore. The Console validates the archive
before changing anything and rolls back automatically if validation fails.

## Schedule

There is no built-in scheduler. Use your host's `cron` or a systemd timer to
run `backup.sh` regularly (for example nightly), and keep several dated copies.
Test a restore periodically — an untested backup is only a hope.

## What backups do not protect against

- Backups are **plaintext**. Anyone who can read the archive can read your
  files. Store them somewhere private and encrypted at the storage level if
  needed. See [Data ownership & encryption limits](DATA-OWNERSHIP-AND-ENCRYPTION.md).
- A backup does not undo a deletion that happened before the backup was made.
- Session cookies and device tokens in the database are part of the backup;
  treat the archive as sensitive.
- SMB/NFS folders mounted from outside dumpbox are **not** included in the
  Server Console backup. Back those up with your host's own tools.
