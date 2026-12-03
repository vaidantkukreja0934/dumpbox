# dumpbox configuration and runtime assumptions

Status: deployment observations were verified against the running installation
and source on 2026-11-04. Listener validation added in the isolated workspace is
implemented and covered by the release CI checks; it was not retrofitted into
the 2026-11-04 running installation. Nothing here is a recommendation unless
explicitly marked.

## Ports

| Process | Port | Source |
|---|---:|---|
| dumpbox backend (production) | 3070 | `PORT=3070` in the running service environment; default in `backend/server.js` |
| dumpbox backend (dev) | 3007 | `package.json` `dev` script sets `PORT=3007` |
| Vite dev server | 3070 | `frontend/vite.config.js` |
| Public Drop gateway | 3071 | `backend/public-drop.js` |
| Isolated test backend | 3072 | `scripts/test-isolated.sh` |

The dev server and the production backend both default to 3070, so the dev
script explicitly moves the backend to 3007. Vite proxies `/dumpbox/api` and
`/api` to 3007.

## Environment variables

The root `.env.example` is a reference template only; dumpbox does not load
`.env` files automatically. Configure variables in the service manager or
export them in the shell that starts the process.

| Variable | Used by | Effect |
|---|---|---|
| `PORT` | `server.js` / `core/runtime-config.js` | Validated decimal listen port from 1 through 65535; default 3070 |
| `HOST` | `server.js` / `core/runtime-config.js` | Validated IP address or DNS hostname; default `127.0.0.1`; wildcard binds require `DUMPBOX_ALLOW_WILDCARD_BIND=1`; IPv6 is supported |
| `DUMPBOX_PUBLIC_DROP_PORT` | `backend/public-drop.js` | Validated listener port from 1 through 65535; default 3071 |
| `DUMPBOX_PUBLIC_DROP_HOST` | `backend/public-drop.js` | Validated IP address or DNS hostname; default `127.0.0.1` |
| `DUMPBOX_PUBLIC_DROP_UPSTREAM` | `backend/public-drop.js` | HTTP/HTTPS origin only; credentials, path, query and fragment are rejected; default `http://127.0.0.1:3070` |
| `DUMPBOX_DATA_DIR` | `server-settings.js`, `auth.js` | Data directory; default `<project>/data` |
| `DUMPBOX_STORAGE_DIR` | `server-settings.js` | Storage root; default `<project>/storage` |
| `DUMPBOX_REGISTRATION_ENABLED` | `server-settings.js` | Enables public account registration when set to `true`; defaults to disabled |
| `DUMPBOX_SMB_VIRTUAL_NAMES` | `core/smb-view.js` | Set to `1` to expose human-readable filenames in generated Samba shares through a hardlink view; requires a writable view root on the storage filesystem |
| `DUMPBOX_SMB_VIEW_ROOT` | `core/smb-view.js`, `core/smb-config.js` | Absolute view root, normally `/storage/smb-view`; share paths become `<root>/u<id>` when the view is enabled |
| `DUMPBOX_SESSION_SECRET` | `auth.js`, `core/webdav.js` | Stable session secret (>= 32 chars); also derives the at-rest key for recoverable WebDAV lock tokens; otherwise a persistent file is generated |
| `DUMPBOX_COOKIE_SECURE` | `auth.js`, `security.js` | `1` sets `Secure` and enables HSTS; only set for client-facing HTTPS |
| `DUMPBOX_TRUST_PROXY` | `core/trusted-proxy.js`, `server.js` | Optional comma-separated trusted proxy IPs/CIDRs; forwarded client addresses are ignored by default; never use `*` or `true` |
| `DUMPBOX_CANONICAL_ORIGINS` | `core/security.js` | Optional comma-separated exact browser origins; when set, mutations must match one of them instead of the request Host header |
| `DUMPBOX_HSTS_INCLUDE_SUBDOMAINS` | `core/security.js` | Set to `1` to add `includeSubDomains` to HSTS (only emitted when `DUMPBOX_COOKIE_SECURE=1`) |
| `DUMPBOX_TURN_URLS` | `core/localdrop-ice.js` | Optional comma-separated `turn:`/`turns:` server URLs; up to 10 |
| `DUMPBOX_TURN_SECRET` | `core/localdrop-ice.js` | Optional TURN REST shared secret (at least 32 bytes); required together with TURN URLs and kept server-side |
| `DUMPBOX_TURN_TTL_SECONDS` | `core/localdrop-ice.js` | Temporary TURN credential lifetime; 60–3600 seconds, default 600 |
| SQLite busy timeout | `core/sqlite-config.js` | Fixed at 5 seconds for lock contention |
| SQLite journal/sync | `core/sqlite-config.js` | WAL required; `synchronous=FULL`; startup fails if WAL is unavailable |
| `DUMPBOX_LOCAL_ROOTS` | `local-files.js` | `Name=/abs/path;Name=/abs/path` import roots (bare absolute paths remain accepted for compatibility); malformed entries or duplicate names fail startup |
| `DUMPBOX_LOCAL_IMPORT_MAX_GB` | `local-files.js` | Import size cap from 1 to 1024 GB; default 5 GB; invalid values fail startup |
| ~~`DUMPBOX_NAS_ROOTS`~~ | — | Removed. External NAS root configuration is no longer supported; dumpbox is itself the storage server |
| `DUMPBOX_SYSTEMD_UNIT` | `admin-runtime.js` | Unit name; default `dumpbox.service` |
| `DUMPBOX_SYSTEMD_SCOPE` | `admin-runtime.js` | `user` (default) or `system` |

## Files and directories

```
<project>/data/
  dumpbox.db            SQLite database (WAL mode)
  dumpbox.db-wal        live write-ahead log
  dumpbox.db-shm        shared-memory file
  server-settings.json  feature flags, storage path, SMB settings, quota settings
  .session-secret       only when DUMPBOX_SESSION_SECRET is not set; kept as a regular mode-0600 file

<storage>/active/       live file contents (per-user subtree: u<id>/<stored-name> for files created after Phase 2; legacy flat names remain readable)
<storage>/trash/        trashed file contents (mirrors the active layout)
<storage>/rooms/        Drop Room files, one directory per room code
```

A same-filesystem sibling directory `.dumpbox-migration-staging` is used by the
data-migration engine while legacy files are copied into per-user subtrees.
It is created next to `<storage>/active` (not inside it) and is removed after a
completed migration. See `docs/DEVELOPMENT.md`.

`server-settings.json` defaults (`core/server-settings.js`):

```json
{
  "webdavEnabled": true,
  "localDropEnabled": true,
  "dropRoomsEnabled": true,
  "registrationEnabled": false,
  "trashRetentionDays": 0,
  "smbEnabled": false,
  "smbInterfaces": null,
  "smbShareName": null,
  "smbUsers": null,
  "smbPendingRevocations": []
}
```

The persisted `storagePath`, when absolute, overrides `DUMPBOX_STORAGE_DIR`.
Changing it is an admin operation and takes the maintenance write lock.
SMB settings are persisted through the same settings file and are validated at
startup; they only describe the *desired* host configuration. The Samba host
provisioning commands are generated by the administrator API and are never
executed by the application.

Public registration is disabled by default. Set
`DUMPBOX_REGISTRATION_ENABLED=true` to enable it at startup, or change
`registrationEnabled` through the administrator feature-settings API. A
persisted setting takes precedence over the environment default. New accounts
receive the default 50 GiB quota.

Automatic trash deletion is disabled by default. An administrator can set
`trashRetentionDays` to an integer from 1 to 3650 through the feature-settings
API. The daily durable cleanup job permanently deletes only files whose trash
timestamp is older than that configured window, using the same staged deletion
and metadata cleanup path as manual permanent deletion. Setting the value back
to 0 disables automatic deletion.

## Service assumptions (observed on this host)

- `dumpbox.service` is active and runs `node <install-dir>/backend/server.js`
  with `PORT=3070`.
- `dumpbox-public-drop.service` is externally managed and runs
  `backend/public-drop.js`; this Core workspace does not alter or restart it.
- Both are systemd units. Admin runtime controls call `systemctl`/`journalctl`
  and use `systemd-run` for start/stop so the command survives the unit cgroup.
- The public hostname is provided by an external reverse proxy/Tailscale Serve,
  not by dumpbox. dumpbox strips a `/dumpbox` prefix if present.

## Prefix and TLS

- The SPA is built with `base: "/dumpbox/"` and calls `/dumpbox/api/...`.
- The backend rewrites `/dumpbox` and `/dumpbox/*` to `/` and `/*`.
- The optional Public Drop gateway serves only `/r/:code`, the built SPA assets,
  and the allow-listed public room GET/upload routes under both `/api` and
  `/dumpbox/api`. Other API paths are denied and the admin entrypoint is never
  served by the gateway.
- Serving dumpbox at `/` without the prefix breaks API calls.
- TLS termination is external. `DUMPBOX_COOKIE_SECURE=1` must be set when the
  public URL is HTTPS.
- When TLS terminates at a proxy on the same machine (e.g. Tailscale Serve or a
  loopback nginx), set `DUMPBOX_TRUST_PROXY=loopback` so forwarded
  `X-Forwarded-Proto: https` is trusted and `req.secure` is true. This is the
  narrow, recommended setting for that topology: only loopback peers are
  trusted, `req.secure` becomes false for any other source, and remote plain
  HTTP remains rejected.
- If a reverse proxy is used and per-client rate limiting/audit attribution
  should use the forwarded client IP, set `DUMPBOX_TRUST_PROXY` to the exact
  proxy IPs or CIDRs that connect directly to dumpbox. Express only accepts
  `X-Forwarded-For` from those trusted hops. The default is no trusted proxies;
  wildcard trust and invalid CIDRs fail startup. Restrict direct access to the
  backend so untrusted clients cannot connect from an address in the trusted
  ranges.

For the isolated Universal Drop receiver, `DUMPBOX_UDROP_TRUST_PROXY` is a **separate** setting. Leave it unset for Tailscale Funnel: official Tailscale documentation states Funnel traffic does not include identity headers, so there is no verified per-client identity to forward. Only set it to `loopback` when a local proxy in front of the receiver strips client-supplied `X-Forwarded-For` headers; otherwise one forged header could be accepted as the client address and rotate rate-limit buckets. With Funnel and no trusted proxy, all public senders conservatively share one loopback bucket.

## Health and readiness

- `GET /healthz` is a liveness probe. It returns `200 {"status":"ok"}` while
  the HTTP process can serve requests.
- `GET /readyz` returns `200` only when SQLite is responsive, its migration
  ledger is at the supported schema version, and the managed active, Trash,
  and Drop Room roots are accessible directories. It returns a generic `503`
  readiness result otherwise.
- Probe responses are uncached and do not include filesystem paths, schema
  details, or exception messages. Reverse proxies may pass `/dumpbox/healthz`
  and `/dumpbox/readyz`; the backend strips the `/dumpbox` prefix.

## Security defaults (isolated Core work)

- The server sends CSP, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a restrictive
  Permissions Policy. CSP permits same-origin scripts and inline styles used
  by the current interface.
- State-changing cookie-authenticated requests require same-origin `Origin` or
  `Referer` metadata. Requests with a foreign host or scheme are rejected.
  Origin-less bearer clients and unauthenticated clients remain supported for
  native authentication flows; cross-origin browser requests include origin
  metadata and are rejected.
- HSTS is emitted only when `DUMPBOX_COOKIE_SECURE=1`; use that setting only
  when the client-facing connection is HTTPS. Behind a TLS-terminating proxy,
  this setting also tells origin validation to expect HTTPS.
- Public share passwords are accepted only in request bodies (JSON), never in
  query strings. The frontend posts `{ "password": "..." }`.
- `HEAD /api/public/share/:token/download` is a probe: it never consumes a
  one-time share or a download credit.
- Login and device credential attempts use persistent SQLite throttles. Public
  share and Notes passwords are throttled per token and IP; upload-request
  passwords per request and IP; room-code discovery per IP. Those counters
  survive process restarts.
- Device tokens are stored as hashes, shown once, listed without their secret,
  and immediately revocable. Device credentials have ordinary-user access and
  cannot call administrator routes. Store them in the client's OS credential
  manager (for example, Secret Service/Keychain/Credential Manager/Android
  Keystore/iOS Keychain), never in source files or URLs.
- LocalDrop uses STUN by default. When TURN URLs and a server-side TURN REST
  secret are configured together, `/api/local/config` returns short-lived HMAC
  credentials for a peer connection, without returning the shared secret. The
  TURN service must validate the same REST secret and accept the issued username
  lifetime. In the shipped browser client (1.1.x) the client uses its
  built-in STUN configuration and does not fetch `/api/local/config`, so
  configuring TURN does not by itself enable relaying for users. Relay
  connectivity still needs validation against the actual TURN service and
  client networks.
- Server backups never include `data/.session-secret`. New backup manifests
  include SHA-256 hashes and byte lengths for the database, settings, and each
  stored file; restore verifies them before accepting the archive. Backup
  staging uses a `mkdtemp` directory under `os.tmpdir()` with `0700`, and the
  database copy is `0600`. Restore syncs validated staged files and directories,
  checkpoints the restored SQLite WAL, and durably records the restart journal
  before swapping data. Startup recovery syncs each database/storage rename and
  rollback. This depends on directory `fsync` support in the underlying
  filesystem; validate that behavior on the deployment host. Older
  checksum-less v1 archives remain restorable.
- Existing backup archives created before this change may contain
  `.session-secret`. Treat them as sensitive: restrict access, do not share
  them, and rotate the session secret after restoring from one.

## Build and run

```bash
npm ci                       # backend deps
npm --prefix frontend ci     # frontend deps
npm run build                # writes frontend/dist (served by the backend)
npm start                    # node backend/server.js
```

The backend serves `frontend/dist` if it exists and falls back to
`frontend/index.html`. `/admin` serves `admin.html` from the same build.

## Development workflow (after the Phase 2 fix)

```bash
npm run dev
# Vite:    http://localhost:3070/dumpbox/
# API:     http://localhost:3070/dumpbox/api/...  -> proxied to 127.0.0.1:3007
```

Before the fix, Vite proxied `/api` (not `/dumpbox/api`) to port 3007 while the
backend listened on 3070, so the dev API was unreachable.

## Tests

```bash
bash scripts/test-isolated.sh
```

Creates `/tmp/dumpbox-test-*`, starts the backend on `127.0.0.1:3072` with
temporary data/storage, creates the `tester` admin, and runs Vitest.
It refuses to run if 3072 is occupied and removes its temp directory on exit.

The isolated suite is the project's primary host-level regression gate and is
run in CI style after each milestone; for v1.1.1 the Docker suite
(`test/run-tests.sh`) is the release gate. A local run on 2026-11-30 exited 0
with backend checks (migrations, concurrency, throttle, trusted proxy, host
adapter, quota, jobs, notes, native auth, SMB config/admin, reconciler, WebDAV
protocol, data migration engine 34 tests, backup/restore drill, pending-restore
journal, v1 route coverage, v1 adapter-family parity + SSE), release-archive
and Docker-installer checks, and frontend Vitest 43/43 files / 319/319 tests.
Asset parity between `frontend/dist` and the native app bundle is a separate
CI check after the build, not part of this script. The harness uses disposable
database and storage directories and refuses to run if port 3072 is occupied.
The v1.1.1 release additionally ran `test/run-tests.sh` (unit, API, real SMB
system, and seven upgrade/rollback cases) against the final image and the
real-browser regression (desktop and mobile) described in `docs/TESTING.md`.

## Runtime assumptions that are not enforced

- Node.js 20.19+ or 22.12+ (checked by `install.sh`).
- Linux with systemd for admin start/stop/logs. Without systemd those endpoints
  report `supported: false`.
- A writable OS temp directory for backup staging.
- A reverse proxy for TLS and the `/dumpbox` prefix.
- SMB support is implemented in source but the actual Samba provisioning is a
  host-level action (installing Samba, writing `/etc/samba/smb.conf.d/...`,
  running `smbpasswd`). The app generates the exact commands and never executes
  them; provisioning must be performed and verified by the host operator. See
  `docs/SMB-INSTALLATION.md`.
- Kernel project-quota enforcement and fanotify-based event watching are
  detected as host capabilities but are not active until the host filesystem is
  configured for them (ext4 `prjquota` mount option, project IDs per user). The
  application falls back to its SQLite reservation-based quota accounting when
  the kernel capability is unavailable.
- Additional host setup boundaries, required service permissions, and pending
  validation is left to the host operator; see `docs/SMB-INSTALLATION.md`.
