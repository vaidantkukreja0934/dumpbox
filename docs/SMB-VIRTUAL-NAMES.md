# SMB Virtual Filename View

DumpBox stores physical files under generated `stored_name` values (for example
`1796144636790-jqeqpqb1erb-841f19540e.pdf`) while the web UI, WebDAV, Rooms and
Universal Drop present the human `original_name` recorded in the database.
Samba shares are rooted at the raw physical tree
(`/storage/active/u<id>/...`), so SMB clients see the generated names.

This feature adds an opt-in **virtual filename view**: a lightweight hardlink
tree that mirrors every active file under its human name, plus a small
reconciliation engine that keeps it in sync with the database and the physical
tree. No physical file is ever renamed, moved out of place, or rewritten; the
view is a pure projection.

## How it works

* A dedicated view root (see environment below) holds one directory per user:
  `u<id>/DUMP` and `u<id>/FILES` with the same folder structure as the web UI.
* Each active file appears as a hardlink whose name is the row's
  `original_name`. Duplicate display names inside one folder are de-duplicated
  in the view only (`name.txt`, `name (2).txt`, ...); the database is not
  touched.
* `backend/core/smb-view.js` runs on the server in the same container:
  * on startup it performs a full reconciliation,
  * it watches the view directory for changes made by SMB clients
    (new uploads, renames, moves, deletions) and reconciles them into the
    physical tree and the database,
  * it is also re-run automatically after every file mutation handled by the
    API (upload, rename, trash, restore, permanent delete, empty trash).
* SMB writes arrive in the view as normal files:
  * **new files** are adopted into the physical tree, get a generated
    `stored_name` and a database row (with MIME detection), then are re-linked
    into the view so the client's open handle keeps working,
  * **renames / moves** update the row's `original_name` / `folder`,
  * **deletions** move the physical file to trash and mark the row trashed
    (same trash semantics as the web UI; `trashRetentionDays` applies). Trash
    uses the same flat layout as the web UI — `<trashRoot>/u<id>/<stored_name>`
    — so restore, download and retention cleanup work for SMB-deleted files.
* Writes through the hardlinks (editing an existing file in place) land on the
  physical inode automatically — there is no copy.

## Requirements

* The view root must be on the same filesystem as the active storage (hardlink
  requirement). The recommended path inside the container is `/storage/smb-view`
  (i.e. `DUMPBOX_STORAGE_DIR/smb-view`), which shares the storage mount with
  the physical user trees. The server refuses to enable the view when the two
  roots are on different devices (`EXDEV` is detected at startup and the view
  is left disabled).
* The view root must be writable by the server user.
* The feature is additive and independent of Samba's own share generation. When
  enabled, generated share `path` entries point at
  `<view-root>/u<id>` instead of the physical user subtree.

## Enabling

Set both environment variables on the server container:

| Variable | Value |
| --- | --- |
| `DUMPBOX_SMB_VIRTUAL_NAMES` | `1` |
| `DUMPBOX_SMB_VIEW_ROOT` | `/storage/smb-view` (absolute, writable) |

Example for the production `docker run`-based deployment:

```bash
docker run -d --name dumpbox-server-server \
  --network host \
  --user 1000:1000 \
  --hostname Vaidantkukrejapc \
  --restart unless-stopped \
  -e DUMPBOX_SMB_VIRTUAL_NAMES=1 \
  -e DUMPBOX_SMB_VIEW_ROOT=/storage/smb-view \
  ... # keep all existing -e and -v flags exactly as they are
  dumpbox/server:1.1.1
```

Or use `scripts/upgrade-smb-view.sh` in this repository, which preserves the
current container specification, backs it up, and recreates the container with
the two additional variables (`--apply` to execute; otherwise it prints the
planned command).

After the server restarts:

1. `docker logs --tail 50 dumpbox-server-server` must contain
   `[DumpBox SMB view] watching <view-root>` and no `initial sync reported
   errors` line.
2. The view root must contain `u<id>/DUMP` and `u<id>/FILES` with human names.
3. Reconnect SMB clients (reconnect refreshes directory caches).

## SMB share layout with the view

* Share `[dumpbox-<user>]` maps to `<view-root>/u<id>`, so SMB clients see
  `DUMP/` and `FILES/` exactly like the web UI, with human filenames.
* All existing share security settings (user authentication, `smb encrypt =
  required`, ownership forcing, masks) are unchanged.

## Safety properties

* **Non-destructive by design.** The physical tree and SQLite rows are the
  source of truth; the view is rebuilt from them. Renaming or deleting a
  physical file would break the mapping, which is why the view never does that.
* **Bulk-deletion guard.** If many canonical view entries disappear at once
  (for example the view is unmounted, cleared by hand, or a backup tool scans
  it), reconciliation refuses to trash dozens of rows in one pass
  (`MAX_BULK_DELETES`). Investigate such events rather than auto-applying them.
* **Cross-account isolation.** Files are never adopted, linked, or renamed
  across `u<id>` boundaries. Projection links that resolve to another user's
  records are removed (they can only exist through host-level tampering), and
  leftover links of trashed / permanently deleted files are cleaned up instead
  of being re-adopted. A well-formed SMB upload is never discarded: only
  verified inode identity decides between "stale projection link" and "new
  file", so even a filename that resembles the generated `stored_name` pattern
  is adopted normally.
* **No periodic scanning.** Reconciliation is event-driven (watcher plus API
  mutation hooks, debounced to 250 ms) and runs once at startup. There is no
  cron-style scan.
* **Trash and folders.** Deletions use the same flat trash layout as the web
  UI — `trash/u<id>/<stored_name>` — and the original folder stays in the
  database row, so restore, downloads and retention cleanup resolve the same
  paths. Restore recreates the folder structure from the row metadata.

## Limitations

* View and active storage must share a filesystem (hardlinks). Mounting the
  view across a separate volume is unsupported.
* SMB clients that implement rename as copy+delete may surface as an adoption
  plus a trash instead of a single rename; this is transparent to the data and
  to the web UI (the old row is trashed, the new name is a fresh row).
* Files created while the server is down appear in the view and are adopted on
  the next startup reconciliation.
* SMB deletions performed while the server is down are **not** detected after a
  restart; the canonical links are simply recreated. This is a deliberate
  safety trade-off: a cold start never risks mistaking a missing or unmounted
  view for a wholesale data deletion. Deletions made while the server is
  running are applied normally.
* Zero-byte files are adopted without a quota reservation (they use no quota).
* The view is not a backup: it contains hardlinks to the same inodes as the
  physical tree.

## Troubleshooting

* `initial sync reported errors` in the logs — the sync runs in a single pass
  and reports per-entry errors; the most common causes are a missing/wrong
  view root, permissions, or a cross-filesystem setup. Fix the cause and
  restart the container (or trigger `app.locals.smbView.sync()`).
* Files not appearing after an SMB write — wait for the debounce
  (`WATCH_DEBOUNCE_MS`, 250 ms) plus sync time; then check the view and the
  `files` table (`sqlite3 <data>/dumpbox.db`). If the write was made while the
  server was down, restart the server.
* `Refusing bulk deletion` in logs — the view lost many entries at once.
  Restore it from the physical tree (`sync()` re-links) after confirming no
  intentional mass delete happened.
