# UmbrelOS installation

## Current status — read this first

A dumpbox app package for UmbrelOS has been **prepared but not submitted and not
tested on an actual UmbrelOS device**. We do not claim UmbrelOS compatibility.
The template lives in `deploy/umbrel/app-template/` in the source tree and
follows the current upstream app contract (`umbrel-app.yml`, `manifestVersion:
2`, `storage.dataRoot: data`, bind mounts under `${APP_DATA_DIR}`, an
`app_proxy` service, a narrow WebDAV auth whitelist and an `exports.sh` that
derives a purpose-specific session secret).

Before it can appear in the Umbrel App Store, the following must happen:

1. A real multi-architecture server image (amd64 and arm64) must be published to
   a public registry with a stable tag and digest. The template currently has
   placeholder image and URL values.
2. The upstream Umbrel app linter must pass and the app port must be checked for
   uniqueness in the store.
3. The app must be tested on physical umbrelOS 2.0.x hardware (amd64 and arm64):
   install, first-run setup, restart, update, storage persistence, WebDAV client
   access through the narrow proxy whitelist, and uninstall with data kept.

None of those steps has been performed. Installing the template manually is for
developers only and is not a supported user path.

## Interim alternative

You can run the [generic server bundle](SERVER-INSTALL.md) on a Linux machine
with Docker and manage it with Portainer, placing a TLS reverse proxy in front.
That is a manual deployment, **not** an Umbrel App Store app. It requires
trusted-proxy and canonical-origin settings to be configured before remote
access works correctly; see [Server distribution](SERVER-DISTRIBUTION.md).

## What will change when it is released

Once the blockers above are closed and the app is accepted, installation will
be done from the UmbrelOS App Store in a few clicks, with first-run account
creation in the browser. This page will be updated at that point. Until then,
do not expect a working store listing.
