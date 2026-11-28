# dumpbox UmbrelOS app package template

Status: **PREPARED, NOT SUBMITTED, NOT PHYSICALLY VERIFIED**.

This directory is a candidate `umbrel-apps` package for dumpbox. It follows the
current upstream conventions (checked 2026-11-28 from the `getumbrel/umbrel-apps`
repository, not from Umbrel's docs site, which was unavailable):

- package is `umbrel-app.yml`, not `manifest.yml`;
- `manifestVersion: 2` for umbrelOS 2.0 storage/folder support;
- `storage.dataRoot: data` so users can move app data to external storage;
- persistent state is bind-mounted under `${APP_DATA_DIR}/data/...`;
- the browser UI uses the `app_proxy` service, with no raw web port published;
- a narrow WebDAV proxy whitelist is used because WebDAV clients cannot present
  an Umbrel browser cookie; dumpbox still enforces its own device-token auth;
- a purpose-specific `DUMPBOX_SESSION_SECRET` is derived in `exports.sh`.

## Blockers before this can become a real App Store package

1. Build and publish a **publicly pullable multi-arch image** for `linux/amd64`
   and `linux/arm64`, pinned by tag **and** multi-arch digest. Replace
   `registry.example.invalid` and the digest in `docker-compose.yml`.
2. Replace the placeholder `website`, `repo`, `support`, `submitter` and
   `submission` values in `umbrel-app.yml` with real public values.
3. Confirm that Umbrel's App Store port `3937` is not already assigned.
4. Validate on physical/real umbrelOS 2.0.x on both architectures: install,
   browser first-run account creation, upload/download, WebDAV client, restart,
   app update, app removal with data preservation, and external data-root move.
5. Have the Umbrel team add storefront screenshot/icon assets; do not commit
   gallery assets or icons to the package.

Until step 4 is complete, do not claim UmbrelOS compatibility. For a manual
interim deployment, use the generic `deploy/server` bundle with Portainer and a
TLS reverse proxy; that path is documented in `docs/SERVER-DISTRIBUTION.md`.
