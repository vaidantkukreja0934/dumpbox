# In-place upgrade to DumpBox v1.1.3 (WebDAV / folder-trash / SMB-size fixes)

This document is the safe upgrade and rollback plan for v1.1.3. Publishing
v1.1.3 does **not** deploy it: the production installation keeps running its
current image until an operator performs the switch below.

**This is an in-place upgrade, not a reinstall.** Nothing below recreates
containers' volumes, accounts, credentials, the database, settings, files,
Trash contents, SMB/WebDAV/Tailscale configuration, or the storage layout.

## 1. What this release changes

- `backend/core/webdav.js`: the WebDAV file lifecycle now receives the
  SMB-view hooks (`onTrashStart`/`onTrashed`/`onPermanentDelete`/
  `onMutation`); DELETE trashes every active duplicate row for the logical
  name (same user only); PROPFIND reuses the physical-file validators
  (`weakEtagForStat`, real mtime/size) shared with GET/HEAD;
  `DAV:displayname` emission and the MOVE view-sync notification are
  preserved.
- `backend/core/managed-file-http.js`: exports `weakEtagForStat` for reuse.
- `backend/core/folder-lifecycle.js`: folder trash/restore/expiry accept
  the same SMB-view hooks — staged inodes are tombstoned before the
  metadata commit, restores notify the view, expired folder-trash records
  tombstone their contents' inodes.
- `backend/core/smb-view.js`: adoption records the post-rename size, and
  the canonical-link pass reconciles `files.size` with the physical file
  (fixes the two production `sizeMismatch` rows on the first syncs after
  upgrade — no manual database edit is needed or performed by the upgrade).
- `backend/core/security.js`: `PROPFIND` is classified read-only so
  TLS-terminating-proxy mounts are not rejected with 403.
- Version alignment: packages, Tauri/Cargo metadata, Debian changelog,
  server `VERSION` constants, Docker label and Compose defaults report
  1.1.3.

**No database schema change.** v1.1.3 runs against the v1.1.2 schema
unchanged; downgrading the image does not require a database restore.

Known untouched item: the legacy `.recycle-u1` directory in the active
storage root (counted as `unsafe: 1` by the integrity check) is left
exactly as it is; it contains old SMB probe files and is not managed
content.

## 2. Pre-flight (on the host)

```bash
cd ~/docker/dumpbox
# 1. Back up database + storage + current repo state (existing script)
./do-release-backup.sh
#    or manually tar:
#    /mnt/dumpbox-data/server-data.gz
#    /mnt/dumpbox-data/server-storage.gz
#    docker inspect dumpbox-server-server > dumpbox-server-server.inspect.json
# 2. Record the currently running image so rollback is one retag away
docker image inspect dumpbox/server:1.1.2 --format '{{.Id}} {{.RepoDigests}}'
docker exec dumpbox-server-server node -e "console.log(require('/opt/dumpbox/backend/core/db').VERSION)"
# 3. Verify the replacement image is the official v1.1.3 build (label check)
docker image inspect dumpbox/server:1.1.3 --format '{{index .Config.Labels "org.opencontainers.image.version"}}'
#    must print 1.1.3; the in-container VERSION check happens after the switch (step 4)
# 4. Confirm DB integrity before switching
docker exec dumpbox-server-server node -e "const D=require('/opt/dumpbox/node_modules/better-sqlite3')(require('/opt/dumpbox/backend/core/db').DATA+'/dumpbox.db'); console.log(D.pragma('integrity_check'))"
```

## 3. Switch the image (compose)

Keep every volume and host mount identical. Only the image tag changes:

```bash
cd ~/docker/dumpbox
sed -i 's|dumpbox/server:1\.1\.2|dumpbox/server:1.1.3|' docker-compose.override.yml docker-compose.yml
docker compose up -d --force-recreate server
docker compose ps
```

> If `DUMPBOX_SERVER_IMAGE` is set in the environment, export
> `dumpbox/server:1.1.3` instead of editing files.

## 4. Post-switch verification

```bash
# Version + health
docker exec dumpbox-server-server node -e "console.log(require('/opt/dumpbox/backend/core/db').VERSION)"   # 1.1.3
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3070/api/v1/session                              # 200
docker logs dumpbox-server-server --tail 50 | grep -i 'smb view'
# WebDAV smoke test: upload a scratch file over the davs:// mount, download
# it back and compare checksums, delete it, wait >10s, confirm it does not
# reappear in the mount or as a new row.
# Integrity: the two known sizeMismatch rows (ids 237, 238) should show
# physical sizes after the first SMB-view syncs; .recycle-u1 remains the
# single benign unsafe count.
```

## 5. Rollback

v1.1.3 makes no schema changes, so rollback is an image retag — no database
restore is needed for a code-level rollback:

```bash
cd ~/docker/dumpbox
sed -i 's|dumpbox/server:1\.1\.3|dumpbox/server:1.1.2|' docker-compose.override.yml docker-compose.yml
docker compose up -d --force-recreate server
docker exec dumpbox-server-server node -e "console.log(require('/opt/dumpbox/backend/core/db').VERSION)"   # previous version
```

Restore the pre-upgrade database/storage backup only if data corruption is
observed; a plain version rollback never touches the database. The
production host additionally keeps the image
`dumpbox/server:1.1.2-pre-webdav-fix-20261216` and the source backup in
`~/docker/dumpbox/backups/pre-webdav-delete-fix-20261216-194656/` from the
December 16 emergency patch, which remains a valid fallback for the
pre-v1.1.3 WebDAV behaviour.
