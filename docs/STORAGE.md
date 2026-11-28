# Storage and where your files live

## The two directories

The server keeps its state in two separate host directories, chosen during
installation:

| Directory | Contains | Back it up? |
| --- | --- | --- |
| **Data directory** | SQLite database (`dumpbox.db`), settings, sessions, migration backups | Yes |
| **Storage directory** | Your active files (under per-user folders), Trash, upload staging, Drop Room files | Yes |

Keeping them separate means you can move large file storage to a bigger disk
without touching the small, sensitive database, and vice versa.

## Inside the storage directory

Files are organised per user (the internal folder names use numeric user IDs
such as `u1`). Internal namespaces such as `@dump` and `@smb` are hidden from
the user interface. The browser and client present a clean, familiar folder
tree; you do not need to understand the internal layout for everyday use.

Do not edit the database or move files around behind dumpbox's back. The
application keeps its own records of what exists; changes made directly on disk
are reconciled at startup but can confuse ownership and quotas. Use the web
interface or the supplied scripts instead.

## Changing storage location

The storage path and data path are set in the private `.env` file beside the
compose file, as `DUMPBOX_DATA_DIR` and `DUMPBOX_STORAGE_DIR`. To move them:

1. Make a backup first — see [Backup & restore](BACKUP-RESTORE.md).
2. Stop the server (`./status.sh stop`).
3. Copy (do not move yet) both directories to the new location, preserving
   ownership and permissions.
4. Update the two paths in `.env`.
5. Start the server (`./status.sh start`) and check `./doctor.sh` and a test
   upload.
6. Only after confirming everything works, remove the old copies.

Never point both variables at the same directory.

## Quotas

Administrators can set per-user storage quotas in the Server Console. Uploads
that would exceed a quota are rejected, and interrupted uploads leave staged
files that dumpbox cleans up automatically. See
[Features](FEATURES.md) and [Server distribution](SERVER-DISTRIBUTION.md).

## Disk space

The server needs free space for uploads and backups. If the disk fills up,
uploads fail and backups may be incomplete. Monitor free space and prune old
backups after confirming newer ones are good. See
[Troubleshooting](TROUBLESHOOTING.md).
