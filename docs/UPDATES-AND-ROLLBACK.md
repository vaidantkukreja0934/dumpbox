# Updates and rollback

## Server (supported Docker/Compose bundle)

Download the newer `dumpbox-server-<version>.zip` from the
[downloads page](DOWNLOADS.md), verify its checksum, unzip it into a **new
folder**, then copy your existing `.env` into that folder (it holds the data
directories and session secret). From the new folder run:

```sh
./upgrade.sh
```

For the current v1.1.3 release, follow the dedicated [v1.1.3 in-place upgrade and rollback guide](UPGRADE-1.1.3.md). It includes release-specific checks and post-upgrade WebDAV verification. Do not use a fresh-install procedure for an existing server.

The upgrade script:

1. makes a backup first;
2. tags the previous container image so it can be restored;
3. rebuilds and deploys the new version (installations that never pinned an
   image, or that still run the default v1.0.0 tag, are moved to the
   release-matched image tag; a custom image pinned via `DUMPBOX_SERVER_IMAGE` is left
   unchanged);
4. waits for a health check;
5. **automatically restores from the backup if health fails**.

If an upgrade appears to break something, check `./doctor.sh`, then restore the
last known-good backup as described in [Backup & restore](BACKUP-RESTORE.md).
Your data directories are preserved by upgrades; the script never silently
recreates a database. If SMB virtual filenames were enabled, the two
`DUMPBOX_SMB_*` variables and the view root must be carried into the new
container; `scripts/upgrade-smb-view.sh` preserves the full container spec.

## Desktop client

There is no automatic updater and no update channel. Download the newer `.deb`
and install it over the existing package:

```sh
sudo apt install ./dumpbox-client_1.1.3_amd64.deb
```

Your server address and login are stored in your user settings, not in the
package, so they survive a client update. To roll back, install an earlier
`.deb` over it (for example the 1.1.0 package from the v1.1.0 release) or
restore the previous AppImage; settings are preserved. See
[Desktop client installation](CLIENT-INSTALL.md).

## Version compatibility

The server and client communicate over the same API. Update the **server
first**, then update clients. If a client cannot connect after a server update,
confirm the server is healthy with `./doctor.sh` and check the address entered
in the client. See [Troubleshooting](TROUBLESHOOTING.md).

## Before updating

- Make a fresh backup and keep the previous one.
- Read the [changelog](../CHANGELOG.md) for the version you are installing.
- Do not start an update on a disk that is nearly full.
