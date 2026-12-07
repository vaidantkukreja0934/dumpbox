# In-place upgrade to DumpBox v1.1.2 (SMB-view restoration)

This document targets the production installation described in the v1.1.2
diagnosis: the host runs SMB virtual-name configuration, but the container was
running v1.1.0 code (the v1.1.1 image tag carried incorrect application code).

The v1.1.2 image restores the implementation. **This is an in-place upgrade,
not a fresh install.** Nothing below recreates containers, volumes, accounts,
or the database; existing user files, passwords, sessions, shares, settings,
and metadata are preserved.

## 1. What this release changes

- Adds `backend/core/smb-view.js` (the SMB ↔ website projection engine) and
  restores `backend/core/inode-map.js` dependencies/wiring.
- Wires the view into the server lifecycle: initial projection before the
  view is exposed, `fs.watch` watcher + 5s poll, 250ms-coalesced API-mutation
  refresh, shutdown cleanup.
- Adds SMB hooks to `file-lifecycle` / `files` (upload, rename, trash,
  restore, permanent delete) and view-root support to SMB config/controller
  generation (`DUMPBOX_SMB_VIEW_ROOT` is used as the share root when
  `DUMPBOX_SMB_VIRTUAL_NAMES=1`).
- Aligns version metadata: app, package, image tag, compose default, labels.

No storage layout change: active/trash/rooms and the view tree stay exactly as
they are.

## 2. Pre-flight (on the host)

```bash
cd /home/vaidantkukreja/docker/dumpbox
# 1. Backup database + storage + current repo state
./do-release-backup.sh            # or the equivalent manual tar of:
#    /mnt/dumpbox-data/server-data           (SQLite + settings)
#    /mnt/dumpbox-data/server-storage        (user files)
#    docker inspect dumpbox-server-server > dumpbox-server-server.inspect.json
# 2. Record the image digest and running version before the switch
docker image inspect dumpbox/server:1.1.1 --format '{{.Id}} {{.RepoDigests}}'
docker exec dumpbox-server-server node -e "console.log(require('/opt/dumpbox/backend/core/db').VERSION)"
# 3. Verify the replacement image's source checksum
docker run --rm dumpbox/server:1.1.2 sha256sum /opt/dumpbox/backend/core/smb-view.js
#    must print:
#    9588ecb7525a515bbe48a95103dc7af61c073161623b4ecebee59da6ce26de0c  /opt/dumpbox/backend/core/smb-view.js
# 4. Confirm DB integrity before switching
docker exec dumpbox-server-server node -e "const D=require('/opt/dumpbox/node_modules/better-sqlite3')(require('/opt/dumpbox/backend/core/db').DATA+'/dumpbox.db'); console.log(D.pragma('integrity_check'))"
```

## 3. Switch the image (compose)

Keep all volumes and host mounts identical. Only the image tag changes:

```bash
cd /home/vaidantkukreja/docker/dumpbox
# If compose currently pins an older tag:
sed -i 's|dumpbox/server:1\.1\.1|dumpbox/server:1.1.2|' docker-compose.override.yml docker-compose.yml
docker compose up -d --no-deps --no-recreate dumpbox-server
docker compose ps
```

> If you set `DUMPBOX_SERVER_IMAGE` in the environment, export it to
> `dumpbox/server:1.1.2` instead of editing files.

### Manual (non-compose) variant

```bash
docker rm -f dumpbox-server-server
docker run -d --name dumpbox-server-server \
  --restart unless-stopped \
  -p 3070:3070 \
  -v /mnt/dumpbox-data/server-data:/data \
  -v /mnt/dumpbox-data/server-storage:/storage \
  -e DUMPBOX_SMB_VIRTUAL_NAMES=1 \
  -e DUMPBOX_SMB_VIEW_ROOT=/storage/smb-view \
  dumpbox/server:1.1.2
```

## 4. First-boot reconciliation (safe)

On startup the server runs the initial projection against the existing view
tree. This is safe and idempotent:

- Existing canonical hardlinks are re-registered; nothing is duplicated.
- The three previously orphaned SMB uploads (single-link view files with no
  database row) are adopted exactly once into canonical storage with their
  original names, and their view entries are kept as hardlinks.
- Stale aliases (e.g. links whose rows were moved via WebDAV/web UI) are
  unlinked; ghost hardlinks of permanently deleted files are removed via the
  tombstone table; wholesale view disappearance is refused (bulk guard).

Watch the first startup log for the view line:

```bash
docker logs --since 10m dumpbox-server-server | grep -i smb
# expect: "[DumpBox SMB view] watching /storage/smb-view"
```

If the initial projection fails (e.g. EXDEV from a wrong view-root filesystem),
the server logs `initial projection failed; view disabled` and continues with
storage intact — investigate before relying on SMB.

## 5. Verification checklist

1. `curl -s http://127.0.0.1:3070/healthz` → `{"status":"ok"}`.
2. Log in to the web UI; all files (including the three adopted SMB uploads)
   are listed with their original filenames.
3. In SMB: upload a test file into a new nested folder, confirm it appears in
   the web UI without refresh within ~5s; delete it later from the web UI's
   Trash and confirm the SMB entry disappears; restore it and confirm it
   returns; permanently delete and confirm the SMB entry is gone.
4. WebDAV: connect with existing device credentials; copy a file; confirm it
   appears in the web UI and SMB.
5. Accounts/settings: confirm every existing user can sign in and their quota
   still applies (a new SMB upload counts against the quota).
6. `docker exec dumpbox-server-server node -e "const D=require('/opt/dumpbox/node_modules/better-sqlite3')(require('/opt/dumpbox/backend/core/db').DATA+'/dumpbox.db'); console.log(D.pragma('integrity_check'))"` → `[{ integrity_check: 'ok' }]`.

## 6. Rollback

Keep the v1.1.1 image available:

```bash
docker tag dumpbox/server:1.1.1 dumpbox/server:1.1.1.pre-v112
```

To roll back, repeat section 3 replacing `1.1.2` with `1.1.1.pre-v112`.
No data migration runs either way; view tables are additive and harmless to a
pre-view image (SMB shares continue to serve the view directory, but the older
image will not maintain it — that is exactly the pre-fix state).

## 7. Notes and limits

- The view is a hardlink projection; the view root must stay on the same
  filesystem as `server-storage` (EXDEV otherwise disables the view).
- Samba configuration is generated from application settings as before; the
  generated share path now points at the view root when virtual names are
  enabled. Re-running the SMB setup page regenerates the same safe fragment.
- `testparm` is still unavailable in the container; syntax validation of the
  generated fragment remains a host-side step (install `samba-common-bin` on
  the host to enable it).
