# Architecture overview

## The three surfaces

dumpbox has one server and two ways to use it:

```
                 +---------------------------+
                 |  dumpbox client (desktop)  |
                 |  Tauri + React webview     |
                 +-------------+-------------+
                               |
                               | HTTP API
                               |
   +---------------------------v---------------------------+
   |                    dumpbox server                      |
   |  backend/server.js  (Express 5, port 3070)             |
   |   +-- core/*         auth, storage, shares, notes,     |
   |   |                   rooms, quotas, WebDAV, jobs      |
   |   +-- SQLite DB      dumpbox.db (data directory)       |
   |   +-- stored files   storage directory                  |
   |   +-- frontend/dist  browser app served at /dumpbox/   |
   +-------------------------------------------------------+
                               ^
                               | HTTPS / browser
                 +-------------+-------------+
                 |  web browser (any device) |
                 +---------------------------+
```

- **Server** (`backend/`, `frontend/dist/`): the only component that owns data.
  A container image built from the pinned `Dockerfile` runs
  `backend/server.js` and optionally two helper services (public Drop Room
  pages and the Universal Drop receiver).
- **Client** (`native/`): a Tauri 2 desktop app. It is a thin native shell around
  the same React frontend, talking to a server over its API. It contains no
  server code and never starts one.
- **Web** (`frontend/`): the React app served by the server at `/dumpbox/` and
  bundled into the native client. Both builds are byte-identical.

## Backend structure

`backend/server.js` assembles the Express app, sessions, routes and service
lifecycles. `backend/core/` holds focused modules: authentication, sessions,
storage engine and ownership, quotas, migrations, users, shares, notes, WebDAV,
Drop Rooms, Universal Drop, jobs, backup/restore and host integration. Host-only
features (SMB provisioning, kernel quotas, fanotify) are gated by environment
flags and never enabled automatically.

Database migrations are committed and run idempotently at startup. An existing
database is never silently recreated.

## Data flow

1. A browser or client authenticates against the server and receives a session
   cookie (or device token for the native gateway).
2. Mutations are checked for same-origin and the user's ownership of the target
   path.
3. Files are written to staging, then published into the user's storage tree
   with no-overwrite semantics; the database is updated alongside.
4. WebDAV clients use a device token and reach the same storage engine.

## Persistence

Two bind-mounted host directories hold everything durable: the **data
directory** (database/config/sessions) and the **storage directory** (files).
The container's writable layer holds no important data. See
[Storage](STORAGE.md) and [Server distribution](SERVER-DISTRIBUTION.md).

## Deployment units

- `deploy/server/` — generic Linux Compose bundle and operations scripts.
- `deploy/umbrel/app-template/` — prepared UmbrelOS package (not verified).
- `native/src-tauri/` — Linux desktop source and packaging configuration. The
  AppImage (primary) and Debian package are built from this source with recorded
  provenance; other formats are not provided.

The client installer never contains server artefacts, and the server bundle
never installs a desktop client.
