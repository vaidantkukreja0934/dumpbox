# dumpbox API v1 plan

Status: **partial implementation**. Native v1 discovery, authentication,
profile read and mutations, browser session inventory/revocation, device management, admin user
listing/create/update, audit and job operations, admin storage-root settings,
owner-scoped file listing/detail/search and upload/download, folder listing,
trash operations, quota capabilities, owner-scoped share management, public
share metadata, Drop Room resources, LocalDrop signaling envelopes, WebDAV
credential management, and upload-request operations are implemented. Notes,
public-note sharing, selected folder mutations, admin user deletion, public
share preview/download, Drop Room upload/download streams, and WebDAV protocol
remain backed by their existing domain handlers.
Unknown routes return `NOT_FOUND` in the v1 error envelope.
Per-device scopes gate the capabilities that are true.

Every `/api/v1/*` response sets `X-dumpbox-API-Version: 1` and private
`no-store` caching, including unknown routes. Unknown paths or unsupported
methods return `{error:{code:"NOT_FOUND",message,requestId}}` instead of an
HTML fallback. Native list/search errors use `{error:{code,message}}`;
compatibility aliases retain the target legacy route's error and success shapes.

---

## 1. Principles

1. The API is the stable contract for the web app and future native clients.
2. Domain services are shared by legacy and v1 routes; v1 is not a second
   implementation.
3. Authorization is checked server-side on every route.
4. Errors are machine-readable and never leak secrets or stack traces.
5. Lists are bounded and cursor-paginated.
6. Uploads support resumption and integrity checks.
7. The OpenAPI document is generated from route schemas, not maintained by hand.

---

## 2. Versioning and compatibility

- New surface: `/api/v1/*`.
- Legacy surface: `/api/*` continues to work.
- Legacy handlers delegate to the same service methods as v1.
- A deprecation is announced in `GET /api/v1/meta` and in response headers
  (`Deprecation`, `Sunset`) before removal.
- Dual-serve for at least one minor release, then remove.
- The `/dumpbox` prefix remains an edge concern; v1 paths are relative to the
  app root.

### `GET /api/v1/meta`

```json
{
  "product": "dumpbox",
  "apiVersion": "1.0.0",
  "serverVersion": "2.0.0",
  "minClientVersion": "1.0.0",
  "capabilities": {
    "deviceTokens": true,
    "browserSessionManagement": true,
    "profileMutations": true,
    "registration": false,
    "shareManagement": true,
    "publicShareMetadata": true,
    "webdav": true,
    "notes": true,
    "persistentChangeEvents": true,
    "dropRooms": true,
    "localDropSignalling": true,
    "fileListing": true,
    "fileMetadata": true,
    "fileSearch": true,
    "multipartUpload": true,
    "resumableUploads": true,
    "sync": false
  },
  "limits": {
    "maxUploadBytes": 21474836480,
    "maxJsonBytes": 2097152,
    "pageSizeDefault": 50,
    "pageSizeMax": 200
  },
  "deviceScopes": ["files:read", "files:write", "notes:read", "notes:write", "shares:read", "shares:manage", "rooms:read", "rooms:manage", "upload-links:manage", "events:read", "storage:read", "storage:write", "system:read", "profile:read", "profile:write"]
}
```

This is a representative response. `serverVersion`, `registration`, host
provider write capabilities, and `maxUploadBytes` reflect the running server
configuration/platform. The returned capability names and scope list are the
authoritative contract; clients must not infer support from a product version.

---

## 3. Authentication principal

### Implemented native v1 routes

| Method and path | Authentication | Response contract |
|---|---|---|
| `GET /api/v1/meta` | Public | Product/version, capability flags and request limits, including registration availability |
| `GET /api/v1/native/meta` | Public | `{data:{product,protocol,secureTransportRequired}}`; native clients must use HTTPS for remote servers and validate the configured URL locally |
| `POST /api/v1/native/login` | Public, persistently throttled | Username/password creates an individual server-side native session; returns a 10-minute access token and 30-day refresh token once, never sets a browser cookie, and marks the response `Cache-Control: no-store` |
| `POST /api/v1/native/refresh` | Public with single-use refresh token | Rotates access and refresh tokens atomically; consumed-token reuse revokes the session and current access token; refresh credentials are SHA-256 hashed at rest |
| `POST /api/v1/native/logout`, `GET /api/v1/native/sessions`, `DELETE /api/v1/native/sessions/:id` | Native session | Logout and owner revocation invalidate access immediately; inventory omits token material |
| `GET /api/v1/admin/users/:id/native-sessions`, `DELETE /api/v1/admin/users/:id/native-sessions/:sessionId` | Administrator | Uses the same role-aware `admin` middleware and revokes individual native devices; tokens are never returned |
| `POST /api/v1/auth/register` | Public when registration is enabled | `{username,password}` creates a USER account with the default 50 GiB quota; disabled by default, validated, and persistently rate-limited by an atomic per-address budget that counts successful attempts; account creation and its audit event commit atomically |
| `POST /api/v1/auth/login` | Public | Uses the existing persistent login throttle and session rotation; password candidates over 1,024 characters are rejected through the common invalid-credentials response after one bounded bcrypt comparison; returns `{data:{user}}` and sets the browser session cookie |
| `POST /api/v1/auth/logout` | Browser session | Destroys the current session and returns `{data:{loggedOut:true}}`; device credentials cannot log out browser sessions |
| `GET/PATCH /api/v1/admin/settings/features` | Administrator | Reads or validates server feature settings, public registration, upload limit, and trash retention; reads and changes require persisted audits, and audit failure withholds settings or rolls back updates; retention defaults to 0 (disabled) and accepts 1–3650 days |
| `GET /api/v1/local/config` | Public | Returns STUN/TURN configuration in `{data:{iceServers,expiresAt}}`; shared TURN secret is never returned |
| `POST /api/v1/local/create`, `POST /api/v1/local/join` | Public, throttled | Creates or joins a two-peer room and returns the short-lived peer bearer once in the `data` DTO |
| `POST /api/v1/local/signal`, `GET /api/v1/local/poll`, `POST /api/v1/local/leave` | LocalDrop peer bearer | Reuses the persistent signaling service; peer ID and bearer must both match, each peer token has durable poll/signaling request budgets, queued messages are isolated across guest sessions, and responses use v1 envelopes |
| `GET/POST /api/v1/webdav/credentials`, `DELETE /api/v1/webdav/credentials/:id` | Browser session | Direct aliases to the WebDAV credential service; a newly created password is returned once, hashes are never returned, credential management is unavailable to device tokens, and inventory is withheld with `503 AUDIT_UNAVAILABLE` if its access audit cannot be saved |
| `GET /api/v1/upload-requests?limit=50&cursor=...` | User/device with `upload-links:manage` | Owner-scoped bounded listing; bearer tokens appear only to their owner because each link grants guest upload access; list and audit event commit together, with `AUDIT_UNAVAILABLE` and no DTO if audit persistence fails |
| `GET /api/v1/admin/smb/status`, `PUT /api/v1/admin/smb/config`, `PUT /api/v1/admin/smb/users`, `DELETE /api/v1/admin/smb/users/:username`, `GET /api/v1/admin/smb/conf-preview` | Administrator | Reports current SMB server configuration and pending host provisioning commands (never applied); validates interfaces/share-name/user patches; lists configured SMB user accounts vs known dumpbox accounts; responds `403` to non-admin principals; `503 SMB_STATUS_UNAVAILABLE` when host probing fails |
| `POST /api/v1/admin/smb/users/:username/password` | Administrator | Changes the SMB password of a configured SMB user (`{password}` required, 8–200 chars; optional `currentPassword` when verification applies): validates username shape and configuration (`400 INVALID_USERNAME`, `404 SMB_USER_NOT_CONFIGURED`/`NO_SUCH_ACCOUNT`, `400 INVALID_PASSWORD`/`INVALID_CURRENT_PASSWORD`), refuses when host provisioning is disabled (`409 HOST_SMB_DISABLED`), applies via the provisioner and reports `ok` with the `verified` state (`409 SMB_PASSWORD_CHANGE_FAILED` on failure); audit `admin.smb.password.change` |
| `POST /api/v1/admin/smb/provision` | Administrator | Executes the genuine SMB host-provisioning workflow for configured app SMB users; passwords must be supplied per username (8–200 chars) and are delivered to the host exclusively via stdin — never stored, logged or placed in argv; returns `409 HOST_SMB_DISABLED` unless host provisioning is explicitly allowed, `409 HOST_SMB_FAILED` with rollback when any host step fails, and a `200` report of created accounts; audit `admin.smb.provision` records success/failure |
| `GET /api/v1/admin/smb/enable-plan` | Administrator | Read-only host plan for one-click SMB activation: OS/package-manager detection, Samba install state, service state, configuration file state (main smb.conf include line, dumpbox conf presence), and available approval methods (`direct`/`pkexec`/`sudo`); never executes or modifies anything |
| `POST /api/v1/admin/smb/enable` | Administrator | One-click host activation: builds the per-user share configuration, writes a generated script that backs up the main smb.conf before appending the include line, writes the dumpbox conf, validates with `testparm`, starts/reloads Samba, and records an apply journal; requires an approval method (`400 INVALID_SUDO_METHOD`), never runs without explicit authorization (the authorization prompt is raised by the chosen method), returns `409 SMB_INSTALL_UNSUPPORTED` when Samba is missing and automatic install is unsupported, `409 HOST_SMB_ENABLE_FAILED` with script output on failure; audit `admin.smb.enable` |
| `GET /api/v1/admin/smb/folders?path=` | Administrator | Enumerates one level of the administrator's dumpbox storage tree for the visual SMB folder picker: returns the selectable root, parent path, effective SMB users, per-entry shared state and share-name previews; hides internal `@smb` paths and dotfiles, never follows symlinks, and rejects `..`/absolute escapes (`400 INVALID_PATH`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 NO_ADMIN`); audit `admin.smb.folders.read` |
| `GET /api/v1/admin/smb/health` | Administrator | Runs an SMB health check (Samba binaries, systemd service state, trusted binding, account tree, run user, generated configuration syntax, shared-folder existence, passdb availability, port 445/139 listeners, encryption requirement) and returns per-check `ok`/`warn`/`fail`/`skip` results with diagnostic detail; read-only and audited as `admin.smb.health.read` |
| `POST /api/v1/admin/smb/service` | Administrator | Starts, stops or restarts the host `smbd` service through a generated fixed-shape script executed with the chosen approval method (`direct`/`pkexec`/`sudo`); requires `{action, confirm:true}` (`400 INVALID_ACTION`, `409 CONFIRM_REQUIRED`, `400 INVALID_SUDO_METHOD`) and reports the verified service state on failure (`409 SERVICE_CONTROL_FAILED`); `409 SERVICE_MANAGER_UNSUPPORTED` when systemd is unavailable; audit `admin.smb.service.<action>` |
| `GET /api/v1/admin/smb/enable-status` | Administrator | Returns the full enable plan (each step with satisfied/supported flags), the most recent enable attempt (stage, state, error, packagesInstalled), and the applied journal; read-only; audit `admin.smb.enable-status.read` |
| `PUT /api/v1/admin/smb/onboarding` | Administrator | Marks the first-run SMB onboarding step completed or reopened (`{completed:boolean}`; `400 INVALID_BODY` otherwise); performs no host changes; audit `admin.smb.onboarding` |
| `POST /api/v1/admin/smb/disable` | Administrator | Reverts a previous activation: removes the dumpbox conf and include line, reloads Samba, clears the apply journal; requires `{confirm:true}` (`409 HOST_SMB_DISABLE_FAILED` otherwise); audit `admin.smb.disable` |
| `GET /api/v1/admin/storage/migration/status` | Administrator | Read-only status of the data-migration engine (current job/state, counts, staging/lock information, recovery-blocked diagnostics) |
| `GET /api/v1/admin/fanotify/health` | Administrator | Reports fanotify listener lifecycle state: `kernel` when the helper is running, `disabled` when the feature/helper is unavailable, `degraded` after bounded restart exhaustion; includes event/overflow/restart counts and helper path |
| `GET /api/v1/admin/storage/capabilities` | Administrator | Host capability report: project-quota availability, fanotify availability, platform, and per-user project-ID assignment status |
| `PUT /api/v1/admin/storage/project-ids/:userId` | Administrator | Allocates (or returns the existing) kernel project-ID for the given user; `507` when all project IDs are exhausted |
| `POST /api/v1/upload-requests`, `DELETE /api/v1/upload-requests/:id` | User/device with `upload-links:manage` | Native handlers call the same owner mutation service as legacy routes; create/revoke audit records commit atomically with the database change, and creation returns the link DTO; failed audit writes return 503 with stable operation-specific create/revoke error codes and preserve state |
| `GET /api/v1/public/upload-requests/:token` | Public | Returns `{data:{ok:true,passwordRequired,expiresAt}}` for a live link; errors use the v1 envelope |
| `POST /api/v1/public/upload-requests/:token/files` | Public | Multipart `{files[]}` (up to 50), optional `X-Upload-Password`; a persistent limit allows 50 upload attempts per link/client address per 10 minutes, password failures have a separate throttle, and expiry is rechecked before quota-reserved atomic owner-file commit; response is `{data:{ok:true,uploaded}}` |
| `/api/v1/notes`, `/notebooks`, `/note-tags`, `/note-templates`, `/note-shares` | User/device with mapped note or share scopes | Existing owner-scoped Notes handlers are reused; JSON successes are wrapped in `{data: ...}` and JSON errors use `{error:{code,message,details?}}`; legacy `/api/notes/:id/upload` commits file, attachment and audit rows atomically and removes staged bytes plus quota reservations if the audit write fails |
| `GET /api/v1/public/note/:token` | Public | Returns `{data:{passwordRequired,title,expiresAt}}` with `no-store`; titles are omitted until a protected note is opened |
| `POST /api/v1/public/note/:token/open` | Public | JSON `{password?}`; password checks use a deterministic single-hash verification path and persistent throttling, view-limit claim plus success audit are transactional, and response is `{data:{note:{title,html,updatedAt},allowDownload,exports}}` |
| `GET /api/v1/public/note/:token/file/:fileId` | Public | Signed attachment URL only; serves an attachment linked to the shared note as a streamed binary response; unavailable files return 404 |
| `GET /api/v1/public/note/:token/export/:format` | Public | Signed export URL with `format` in `md`, `txt`, `html`, or `docx`; streamed response uses its format-specific media type and attachment disposition |
| `GET /api/v1/session` | Optional session or device bearer | `{authenticated,user}` |
| `GET /api/v1/users/me` | User | Safe profile DTO without credential fields |
| `PATCH /api/v1/users/me/username` | Browser session | Requires current password; username uniqueness and password state are rechecked transactionally |
| `POST /api/v1/users/me/password` | Browser session | Requires current password; preserves current session and revokes the user's other browser sessions |
| `PUT/DELETE /api/v1/users/me/avatar` | User | Validated image data URI update or removal; returns a safe profile field DTO |
| Device scope note | Device tokens | `profile:write` covers avatar mutations. Username and password changes require a browser session and are intentionally denied to device tokens, even when they hold `profile:write`. |
| `GET /api/v1/devices`, `POST /api/v1/devices`, `DELETE /api/v1/devices/:id` | Browser session | Owner-scoped device DTOs; inventory access is audited in its read transaction. Creation requires explicit nonempty scopes and returns the bearer once. If the transactional write/audit fails, create and revoke return `503` with `DEVICE_CREATE_FAILED` or `DEVICE_REVOKE_FAILED`; no token is returned and state changes roll back. |
| `GET /api/v1/sessions`, `DELETE /api/v1/sessions/:id` | Browser session | Owner-scoped opaque session handles; raw session IDs are never returned. Inventory access is audited in its read transaction and returns `AUDIT_UNAVAILABLE` without handles on failure. Revocation and its success audit commit atomically; audit failure returns `SESSION_REVOKE_FAILED` and preserves the session. Current-session store cleanup happens only after that commit. |
| `GET /api/v1/admin/users/:userId/sessions`, `DELETE /api/v1/admin/users/:userId/sessions/:id` | Administrator | Direct aliases to the safe session handlers; DTOs use v1 envelopes, inventory reads require a persisted audit event, and revocation plus its audit event commit atomically. Audit failures return `AUDIT_UNAVAILABLE` or `SESSION_REVOKE_FAILED`. |
| `GET /api/v1/admin/users`, `POST /api/v1/admin/users`, `GET /api/v1/admin/users/:id`, `PATCH /api/v1/admin/users/:id` | Administrator | Safe user DTOs; list is paginated by `before`; list/detail reads commit an access audit with the query and fail closed with `503 AUDIT_UNAVAILABLE`; last active administrator is protected; create/update and audit are atomic, and an audit outage rolls mutations back |
| `GET /api/v1/admin/users/:userId/devices`, `DELETE /api/v1/admin/users/:userId/devices/:id` | Administrator | Lists only safe device metadata for the selected account and revokes only credentials owned by that account; both actions commit their audit event atomically; inventory/revocation audit failures return 503 and preserve state |
| `DELETE /api/v1/admin/users/:id` | Administrator | Native v1 handler backed by the shared user-admin service; refuses self-deletion, the last active administrator, or accounts that own data. Account and credential deletion plus the audit record commit atomically. Success returns `{data:{id,deleted:true}}`; failures use `{error:{code,message,details}}`. |
| `GET /api/v1/admin/audit` | Administrator | Bounded audit-event page |
| `GET /api/v1/admin/overview` | Administrator | Aggregate account, active-file, Trash, and active file/folder/bundle share totals; excludes revoked, expired, and exhausted links; fails closed if its read audit cannot be saved; does not expose host paths |
| `GET /api/v1/admin/jobs`, `GET /api/v1/admin/jobs/:id`, `POST /api/v1/admin/jobs/:id/cancel` | Administrator | Safe job status DTOs include bounded structured handler results and `cancellationRequested`; inventory/detail reads commit access audits and fail closed; pending jobs cancel immediately, while running jobs receive a cooperative cancellation request and return `202`; each new transition commits with its audit event; terminal job history is retained for 90 days and pruned in bounded daily batches |
| `GET /api/v1/admin/runtime`, `GET /api/v1/admin/runtime/logs`, `POST /api/v1/admin/server/start`, `POST /api/v1/admin/server/stop` | Administrator browser session | Host adapter status is withheld unless its access audit is saved; logs are redacted and audit-gated; control requires an audited intent before enqueueing and remains unavailable unless the selected host adapter supports service management; an audit outage prevents status/log disclosure or host action |
| `GET /api/v1/admin/backup` | Administrator | Persists an audit event before streaming a ZIP backup with SHA-256 checksums for the database, settings and each storage payload file; binary response retains the v1 version and no-store headers; audit failure returns the v1 `AUDIT_UNAVAILABLE` envelope before streaming |
| `POST /api/v1/admin/restore` | Administrator | Multipart `backup` ZIP upload through the staged, migration-validated restore service; persists the validated request audit before exclusively publishing its restart marker; versioned error envelope; requires a service-manager restart capability |
| `GET /api/v1/files?limit=50&cursor=...` | User | `{data:[file DTO],page:{nextCursor,hasMore}}`; descending file ID cursor |
| `POST /api/v1/files` | User | Multipart `{files, folder?}`; `{data:{folderPath,files:[file DTO]}}` with quota reservation, staged commit, and transactional success auditing; audit failure rolls rows and staged bytes back |
| `POST /api/v1/uploads`, `GET /api/v1/uploads/:id`, `PUT /api/v1/uploads/:id/parts/:n`, `POST /api/v1/uploads/:id/complete`, `DELETE /api/v1/uploads/:id` | User | Owner-scoped resumable uploads; create JSON `{name,folder,size,mime}`, upload each part as a raw request body with `application/octet-stream`, complete with JSON `{hash?}`, inspect received part numbers, or cancel and release quota; parts are zero-based and publication verifies declared size/hash |
| `GET /api/v1/files/:id` | Owner | `{data:file DTO}`; another owner's file returns 404 |
| `GET /api/v1/files/:id/content` | Owner | Owner-scoped streaming attachment with byte-range and conditional-request support; opens a root-confined no-follow file descriptor and persists its access audit before streaming; returns `AUDIT_UNAVAILABLE` without sending content if that audit fails |
| `GET /api/v1/files/:id/preview` | Owner | Owner-scoped inline stream with no-follow descriptor, audit-before-bytes, range support, and sandbox CSP for HTML/SVG; JSON errors use v1 envelopes |
| `POST /api/v1/files/zip` | User | `{files?:number[],folders?:string[]}` streams an owner-scoped ZIP from already-opened managed-file descriptors; selected IDs/paths are validated, at most 100 selections and 256 files are accepted, each file audit must persist before archive bytes are sent, and errors use v1 envelopes |
| `GET /api/v1/search?q=...&limit=50&cursor=...` | User | `{data:[file/folder DTO],page:{nextCursor,hasMore}}`; stable name/kind/ID cursor |
| `GET /api/v1/folders?path=...&limit=50&cursor=...` | User | Owner-scoped direct children sorted by name/kind/ID; `{data:{path,items,folders,files},page:{nextCursor,hasMore}}`; `items` preserves the combined page order and the type-specific arrays remain for convenience; each page contains at most `limit` child entries |
| `POST /api/v1/folders` | User | `{name,parent?}` calls the same transactional folder-creation service as the legacy route and returns `{data:{id,name,path,createdAt}}`; parent is owner scoped and the success audit commits with the folder row |
| `POST /api/v1/files/:id/trash` | User | Owner scoped managed-storage move with rollback on database or audit failure; audit failure returns `503 AUDIT_UNAVAILABLE`; `{data:{id,trashed:true}}` |
| `POST /api/v1/trash/:id/restore` | User | Owner scoped managed-storage restore with no-overwrite conflict handling, serialized quota enforcement, and rollback on audit failure; audit failure returns `503 AUDIT_UNAVAILABLE`, 413 uses `QUOTA_EXCEEDED`; success is `{data:{id,restored:true}}` |
| `DELETE /api/v1/trash/:id` | User | Stages file data, removes owned metadata and share references transactionally, then finalizes deletion |
| `DELETE /api/v1/trash` | User | Applies the same rollback-safe permanent deletion to all of the account's trashed files |
| `POST /api/v1/files/:id/rename` | User | `{name}` updates the owner scoped file name and preserves its current extension when omitted |
| `POST /api/v1/files/:id/move` | User | `{folder}` moves a file to an existing owner scoped folder |
| `POST /api/v1/files/:id/copy` | User | `{folder?}` reserves quota, copies through managed storage, and transactionally audits the new file; audit failure rolls back metadata, bytes, and reservation |
| `GET /api/v1/shares` | User | Owner-scoped file, folder, and bundle shares with password-required and revocation state; list and access audit are read together, and an audit outage withholds all share tokens |
| `POST /api/v1/shares` | User | `{files?,folders?,password?,expiresIn?,maxDownloads?,oneTime?}` creates a protected owner-scoped share or bundle; create and audit are atomic, with `AUDIT_UNAVAILABLE` on rollback |
| `DELETE /api/v1/shares/:token` | User | Revokes only a share created by the caller; revocation and audit are atomic, with `AUDIT_UNAVAILABLE` on rollback |
| `GET /api/v1/public/shares/:token` | Public | `{data:share DTO}` with expiry, revocation, and download-limit checks; success and error responses use `Cache-Control: no-store`; error envelope is versioned |
| `POST /api/v1/rooms` | User | `{hours:1|6|24|168}` creates an owner-attributed Drop Room when enabled |
| `GET /api/v1/rooms?limit=50&cursor=...` | User | Bounded owner-only active room inventory with file count and stored bytes |
| `GET /api/v1/rooms/:code?limit=50&cursor=...` | Public | Rate-limited room metadata with bounded file listing and an owner indicator when viewed in the owner's browser session; metadata is returned only after its audit is persisted |
| `DELETE /api/v1/rooms/:code`, `DELETE /api/v1/rooms/:code/files/:id` | Owner | Direct aliases to the existing staged room/file deletion handlers; results use the v1 envelope |
| `POST /api/v1/folders/:id/{rename,move,copy}`, `DELETE /api/v1/folders/:id` | User | Owner-scoped folder operations use the shared domain handlers. Folder copy revalidates the source folder, descendants and files inside its write transaction, consumes a quota reservation, then checks current quota before publishing; a changed snapshot returns `FOLDER_CHANGED`, quota rejection returns `QUOTA_EXCEEDED`, and audit failure returns `AUDIT_UNAVAILABLE` with filesystem and database rollback. Responses use v1 envelopes. |
| `POST /api/v1/rooms/:code/upload`, `GET /api/v1/rooms/:code/files/:id/{download,preview}` | Public | Direct aliases to the shared reservation-protected upload and public stream handlers; upload returns `{data:{files}}`, public errors use v1 codes, and successful bytes remain streamed |
| `GET /api/v1/public/shares/:token`, `POST|GET /api/v1/public/shares/:token/{preview,download,content}` | Public | Direct aliases into the shared share domain handlers; password checks, throttling, audit, download claims and no-follow streaming remain centralized there; metadata returns `{data:shareDTO}` with `no-store`, JSON errors use stable v1 envelopes, and binary success remains streamed |
| `/api/v1/local/{config,create,join,signal,poll,leave}` | Public config/create/join; peer bearer for signal/poll/leave | Direct aliases to the persistent LocalDrop domain handlers; API middleware supplies v1 envelopes while peer authorization, expiry, budgets, and audits remain enforced by the domain service |
| `GET /api/v1/trash?limit=50&cursor=...` | User | `{data:[trashed file DTO],page:{nextCursor,hasMore}}`; descending ID cursor |
| `POST /api/v1/folders/:id/trash` | User | Moves the owner-scoped folder tree into Trash; active shares block the operation, file bytes are staged through the recoverable deletion journal, and folder/file metadata plus `folder.trash` audit commit atomically |
| `GET /api/v1/trash/folders?limit=50&cursor=...` | User | Owner-only paginated folder Trash inventory with original path, folder/file counts, bytes and timestamp; descending ID cursor; commits `folder.trash.list` with the owner-scoped read and withholds the inventory with `503 AUDIT_UNAVAILABLE` if audit persistence fails |
| `POST /api/v1/trash/folders/:id/restore` | User | Recreates the folder tree and restores files moved by the folder Trash operation; handles already-restored or permanently deleted files, rejects path/content conflicts, checks quota in the write transaction, and commits `folder.restore` audit with metadata; storage work remains recoverable across interruption |
| `GET /api/v1/storage/capabilities` | User | Owner-only quota usage includes managed files and active bytes attributed to dumpbox-managed host-provider paths (`providerUsedBytes`), plus active reservations, upload limit, and supported client features; no host paths or mount details |
| `GET /api/v1/storage` | User/device | Owner-scoped storage totals in the v1 data envelope; the legacy route keeps its original response shape |
| `GET /api/v1/events` | User or device with `events:read` | Authenticated per-user server-sent events with bounded `Last-Event-ID` replay; emits `reset` when the cursor predates retained history |
| `GET /api/v1/storage/providers` | User/device with `storage:read` | Lists only configured host-path providers granted to the caller; includes authorized path prefixes, per-prefix permission, and available capabilities (`write`, `quota`, `copy`, `move`, `delete`, `trash`, `restore`, `purge`, and `overwrite` require Linux safe-write support), never host paths; commits `storage.provider.inventory` with the owner-scoped read and returns `503 AUDIT_UNAVAILABLE` without inventory if the audit fails; per-user quota includes files created through dumpbox, not pre-existing or out-of-band provider content |
| `GET /api/v1/storage/providers/:id/health` | User/device with `storage:read` and provider grant | Read-only availability state; whole-volume capacity is returned only when the caller has a root-level grant |
| `GET /api/v1/appearance` | User | Owner-only saved appearance profile with `{profile,version,updatedAt}`; users without a profile receive defaults and version 0 |
| `PUT /api/v1/appearance` | User | Saves the owner's appearance profile with optimistic version concurrency; stale versions receive 409 with the current profile; commits `appearance.save` audit and an `appearance` SSE change for the owner's other sessions |
| `GET /api/v1/appearance/fonts` | User | Lists the owner's uploaded font metadata with authenticated file URLs; no other user's fonts are visible |
| `POST /api/v1/appearance/fonts` | User | Uploads a validated WOFF2/WOFF/TTF/OTF font (≤5 MiB, 12 per user) to private per-user storage outside the web root; commits `appearance.font.upload` audit |
| `GET /api/v1/appearance/fonts/:id/file` | User | Streams an authenticated, owner-scoped font binary with `nosniff` and private caching; unknown or cross-user IDs return 404 |
| `DELETE /api/v1/appearance/fonts/:id` | User | Removes an owner-scoped font record and its stored binary atomically |
Provider Trash uses the configured `trashRetentionDays` setting for automatic
cleanup; zero disables expiry. Recovery runs during API startup and when a
provider Trash inventory is requested. The migration journal retains
`pending`, `purging`, and `recovery_required` states so a restart can restore,
finish an explicitly requested purge, or surface a conflict without discarding
the only recorded copy.

Limits are 1–200 items per page; search text is 1–200 characters. Cursors are
base64url encoded and validated. Ownership filters are applied in SQL before
pagination. File list/search cursors are opaque continuation markers, not
authorization credentials.

Examples:

```http
GET /api/v1/files?limit=1
Cookie: connect.sid=…
```

```json
{
  "data": [{"id": 42, "name": "report.pdf", "size": 1200, "mimeType": "application/pdf", "createdAt": "2026-11-05T00:00:00.000Z", "folderPath": ""}],
  "page": {"nextCursor": "NDI", "hasMore": true}
}
```

```http
GET /api/v1/search?q=report&limit=50
Authorization: Bearer <device-token>
```

### Legacy-backed compatibility aliases

Selected file mutations and supported domain namespaces map to their existing
authorization-checked routes. Folder rename/move/copy/delete and Notes JSON
aliases use v1 DTO/error adapters; other aliases may still expose legacy DTOs.
The Notes compatibility map is method-specific and only forwards registered
Notes routes. Do not assume a namespace is supported just because it exists in
the compatibility list; unlisted paths/methods return `UNSUPPORTED_RESOURCE`.

The administrator backup download and restore upload are compatibility aliases
to the existing backup service. Backup is a binary stream; restore keeps the
multipart `backup` field and staged restart workflow while adapting its errors
to the v1 envelope. Both are administrator-only. Restore requires a configured
service manager and must be exercised only through the isolated recovery
workflow or approved host validation.

`GET /api/v1/admin/backup` returns `application/zip` with an attachment filename,
`Cache-Control: no-store`, and the v1 response-version header. The archive
contains a point-in-time SQLite backup, settings, and managed storage with
integrity data in `manifest.json`; it excludes session signing secrets. Clients should stream the response to a
restricted temporary file, then atomically move it to their selected backup
location after the download succeeds.

Session handles are SHA-256-derived opaque values. Raw session IDs are never
returned, and device bearer credentials cannot inspect/revoke browser sessions
or manage device credentials. Password changes revoke other browser sessions.
Profile mutation paths use native v1 handlers and are browser-session gated
where credential verification is required. Administrator session routes are
direct aliases to their audited domain handlers.

`GET /api/v1/storage` returns the existing owner-scoped storage totals DTO in
`{data:...}`. The `/api/v1/admin/jobs` routes use the durable queue directly
and remain administrator-only.

```ts
type Principal =
  | { kind: "user"; userId: string; role: "ADMIN" | "USER"; sessionId: string }
  | { kind: "device"; userId: string; role: "ADMIN" | "USER"; deviceId: string; scopes: string[] }
  | { kind: "anonymous" };
```

- Web: `Cookie: connect.sid=...` (existing session).
- Native: `Authorization: Bearer <device-token>`.
- WebDAV: existing Basic token credentials, unchanged.
- WebDAV connection URL, credential handling, and implemented lock behavior:
  [`WEBDAV.md`](WEBDAV.md). DAV verbs remain on the existing `/webdav/`
  protocol route; v1 exposes owner-scoped credential management only.
- Public links: anonymous, scoped to the token in the path.

Rules:

- Every route declares `public`, `authenticated`, or `admin`.
- The principal is resolved once at the edge and passed to services.
- A device token has explicit scopes (`files:read`, `files:write`,
  `notes:read`, `shares:manage`, `rooms:read`, `rooms:manage`, `profile:read`, and related
  permissions). Both v1 and legacy device issuance require a nonempty scope
  list. Granular tokens are denied
  from routes without an explicit scope mapping, and no device token can use
  administrator routes even if a stored credential contains unknown scopes.
  `rooms:read` covers owner room inventory, while `rooms:manage` covers room
  creation and authenticated legacy/v1 room/file deletion routes. Public room
  metadata/upload routes remain anonymous and do not grant additional
  authority through a bearer token.
  Migration 10 narrows previously broad `user` credentials to file read/write
  and profile read; tokens must be reissued with explicit scopes to regain
  other permissions. The supported scope catalog is implemented in
  `backend/core/device-scopes.js`.
`GET /api/v1/meta` publishes the supported granular scope list as `deviceScopes`;
administrator scopes are intentionally absent because device principals cannot
use administrator APIs.
- Device tokens are hashed at rest and revocable individually.
- CSRF protection applies to cookie-authenticated non-GET requests. Bearer
  requests are not browser-CSRFable but still validate `Origin` where relevant.

---

## 4. Error format

All v1 errors use one envelope:

```json
{
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "Storage quota exceeded",
    "details": { "usedBytes": 1048576, "quotaBytes": 1048576 },
    "requestId": "req_01J..."
  }
}
```

Rules:

- `code` is stable and uppercase snake case.
- `message` is safe for users and may be localized later.
- `details` is optional, structured, and contains no secrets.
- `requestId` matches the server log entry.
- HTTP status is meaningful: 400 validation, 401 unauthenticated, 403
  unauthorized, 404 missing, 409 conflict, 410 gone, 413 quota/size, 416
  unsatisfiable byte range, 429 rate limited with `Retry-After`, 500 internal,
  503 temporary service/audit/storage unavailability, and 507 insufficient
  staging or storage capacity. 412 and 423 are WebDAV protocol statuses and
  keep the WebDAV response behavior.
- Legacy routes keep their current error shape until they delegate to v1.

Initial code list:

```
VALIDATION_FAILED
UNAUTHENTICATED
FORBIDDEN
NOT_FOUND
CONFLICT
GONE
QUOTA_EXCEEDED
PAYLOAD_TOO_LARGE
RATE_LIMITED
USER_HAS_DATA
FOLDER_HAS_ACTIVE_SHARES
FOLDER_IN_ACTIVE_BUNDLE
SHARE_PASSWORD_REQUIRED
SHARE_PASSWORD_INCORRECT
UNSUPPORTED_CAPABILITY
INTERNAL_ERROR
```

---

## 5. Resource model and DTOs

- Database-backed v1 DTO IDs are currently integers; public share tokens,
  room codes, device/session handles, and upload identifiers use opaque strings.
  Clients must preserve IDs in the JSON type returned by each endpoint.
- Timestamps are ISO-8601 UTC with `Z`.
- Byte sizes are integers.
- DTOs never expose `stored_name`, password hashes, token hashes, session ids,
  or absolute filesystem paths.

Core resources:

```
/api/v1/session
/api/v1/users
/api/v1/files
/api/v1/folders
/api/v1/shares
/api/v1/rooms
/api/v1/notes
/api/v1/uploads
/api/v1/admin/...
```

---

## 6. Pagination and cursors

List endpoints return:

```json
{
  "data": [],
  "page": { "nextCursor": "continuation-or-null", "hasMore": false }
}
```

- File, trash, search, folder-child, room, share, and upload-request listing endpoints accept
  bounded `limit` and endpoint-specific cursors; most default to 50 and cap at
  200. Verify each route's documented default and cursor parameter before
  relying on shared pagination behavior. Administrator user listing currently
  uses a `before` ID parameter.
- File, trash, room, share, and upload-request cursors encode the last ID in
  base64url; search cursors encode the last `{name,kind,id}` key. These values
  are unsigned continuation markers, not credentials or tamper-protection.
- Current list envelopes use `{data, page:{nextCursor,hasMore}}`. Endpoint
  sorting is implemented in its route and is not yet uniformly documented.
- A per-user change journal exists internally, but there is no
  `GET /api/v1/changes` endpoint yet. The metadata capability `sync` is false;
  change-feed/tombstone synchronization remains unimplemented.

---

## 7. Upload handling

### Simple upload (compatible with today)

```
POST /api/v1/files
Content-Type: multipart/form-data
fields: files[], folder
```

- Used for small files and the current web UI.
- Same quota and ownership checks as today.

### Resumable upload

```
POST /api/v1/uploads
{ "name": "report.pdf", "folder": "Work", "size": 12345678, "mime": "application/pdf" }
→ { "id": "upl_...", "partSize": 8388608, "expiresAt": "..." }

PUT /api/v1/uploads/:id/parts/:n
Content-Type: application/octet-stream
<bytes>

POST /api/v1/uploads/:id/complete
{ "hash": "sha256:..." }
→ { "file": { ... } }
```

Rules:

- `POST /api/v1/uploads` reserves quota for the declared size. If the final
  size exceeds it, `complete` fails with `QUOTA_EXCEEDED`.
- Parts are written to a staging directory with `0700`; part files are `0600`.
- Parts are idempotent: re-uploading the same part replaces it.
- `complete` verifies the declared size and optional hash before publishing.
- Publishing uses the storage engine's atomic commit; a partial upload never
  appears as a file.
- Expired sessions are purged by a job.
- `DELETE /api/v1/uploads/:id` cancels and releases the reservation.
- Concurrent `complete` calls publish exactly once.
- Part indices are zero-based. All parts except the final part are exactly
  8 MiB; the final part contains the remaining bytes. Upload state and parts
  are scoped to the authenticated owner. `GET /api/v1/uploads/:id` returns
  the current state and received part indices. Upload routes use the standard
  v1 error envelope and response-version header.
- `POST /api/v1/uploads` returns `201` with `data.id`, `data.partSize`, and
  `data.expiresAt`; each part PUT returns `data.partNumber` and
  `data.receivedBytes`; completion returns `data.file` and an `idempotent`
  flag. Cancellation returns `data.cancelled`.

---

## 8. Rate limiting and authorization

### Route classes

| Class | Examples | Policy |
|---|---|---|
| Public token | share metadata/download/preview, room join | per-IP + per-token; strict on passwords |
| Auth | login, setup | per-IP + per-username, persistent |
| User | files, folders, shares, notes | per-user fair-use limit |
| Admin | user CRUD, backup, restore, runtime | per-admin + audit |
| Upload | upload sessions | per-user concurrency and byte budget |

### Requirements

- Password attempts on public shares are throttled per token and per IP. The
  pre-Codex phase added an in-memory 10-failures/10-minutes throttle; a
  persistent version is required for v1.
- Drop Room codes and upload-link tokens are rate limited per IP and per code.
- Login throttling must survive restart or be backed by SQLite.
- Rate-limit responses use `429` with `Retry-After`.
- Authorization is checked before body parsing where possible.
- Admin routes require an admin principal even if the UI hides them.

---

## 9. OpenAPI and clients

`docs/openapi-v1.json` is generated by `scripts/generate-openapi-v1.js` from the
native v1 route inventory in this document. It contains 104 paths and 127
operations, browser-session, device-bearer and separate LocalDrop-peer
authentication schemes, path/query parameters, shared error/page schemas,
route-specific successful HTTP statuses (`201` for resource creation, `202`
for accepted asynchronous operations, and `206` for supported byte ranges),
and documented error statuses. `416` is bodyless and rate-limited operations expose `Retry-After`,
typed request bodies for native auth/profile/device/file/folder/share/room,
resumable-upload and SMB-admin capability/status/config/users responses,
request media types for JSON,
multipart and raw streams, and each operation's documented request/response
contract text. Machine-readable response DTOs now cover session discovery,
profile, devices, session inventory, managed file listing/upload/detail and
rename/move/copy, Trash listing and mutation envelopes, owned share
listing/creation/revocation, Drop Room creation/inventory/public metadata, and
resumable upload session/part/completion responses. Administrator audit/user
pages and mutations, overview, job inspection/cancellation, runtime/log
summaries, and the accepted staged restore response also have typed envelopes;
administrator storage inventory includes capability status and migration
status/history variants; SMB admin status/config/users/conf-preview operations
also have concrete DTOs; durable job states match the queue (`pending`,
`running`, `succeeded`, `failed`, `cancelled`). Mixed folder
children retain their ordered tagged DTO. Endpoints that accept either a browser session or scoped device
token declare both alternatives. LocalDrop
bootstrap remains public, while peer exchange requires its short-lived
`Authorization: LocalDrop ...` credential. Run `npm run openapi:generate` to
regenerate it; `node scripts/test-openapi-v1.js` checks repeat generation,
path prefixes, these authentication distinctions, stream media types, the
common error schema, and literal v1 `app.METHOD` registrations in backend
source against the generated contract. Public Note metadata/open responses have
typed DTOs, and signed attachment/export routes describe binary media types.

This is not yet a full runtime route-schema system: compatibility and many
domain success DTOs are not yet machine-typed, rate-limit classes are not uniformly represented,
the drift check inspects literal registrations in source rather than Express's
mounted runtime route table, and TypeScript types/client SDK generation remains
outstanding. These are remaining API completion requirements; the generated
document explicitly marks the contract as partial.

---

## 10. Legacy compatibility matrix

| Legacy route | v1 replacement | Notes |
|---|---|---|
| `POST /api/upload` | `POST /api/v1/files` | Keep multipart shape |
| `GET /api/files/:id/download` | `GET /api/v1/files/:id/content` | Range support |
| `POST /api/files/:id/trash` | `POST /api/v1/files/:id/trash` | Same semantics |
| `POST /api/folders` | `POST /api/v1/folders` | Same validation |
| `POST /api/shares` | `POST /api/v1/shares` | Password in body only |
| `GET /api/public/share/:token/download` | `GET /api/v1/public/shares/:token/content` | HEAD never consumes |
| `GET /api/events` | `GET /api/v1/events` | `Last-Event-ID` |
| `/api/admin/*` | `/api/v1/admin/*` | Same admin gate |

During transition, legacy routes call the v1 service layer and keep their old
response shape. The mapping layer is thin and tested on both surfaces.

---

## 11. Security requirements

- Passwords only in request bodies, never query strings.
- HEAD and metadata requests never consume one-time shares.
- Share consumption is atomic: one successful download for a one-time link.
- Expiry and revocation are rechecked in the same atomic claim that consumes a
  public download credit.
- Error responses never echo passwords, tokens, or filesystem paths.
- Request logs redact `password`, `token`, `authorization`, and `cookie`.
- Public link tokens are high-entropy and unguessable.
- Room codes may stay short for usability but must be rate limited.
- Every admin mutation is audited.
- Backups never include the session secret.

---

## 12. Acceptance criteria for API v1

1. `/api/v1/meta` reports accurate capabilities.
2. Every v1 route declares auth class, schemas, errors, and rate-limit class.
3. Legacy and v1 routes share the same service implementation.
4. OpenAPI generation is part of the build and fails on drift.
5. Cursor pagination is stable under concurrent inserts.
6. Resumable uploads survive a process restart and never publish partial files.
7. One-time share consumption is atomic under concurrent requests.
8. Password attempts are throttled and logged without the password.
9. The isolated suite covers every new route and the legacy compatibility matrix.
10. No existing client breaks during the transition.
## Operational probes

The unauthenticated process probes are outside the versioned resource API:

- `GET /healthz` reports process liveness with `{ "status": "ok" }`.
- `GET /readyz` reports readiness with `{ "status": "ok", "checks": { "database": true, "schema": true, "storage": true } }`; if a dependency is unavailable it returns HTTP 503 and false checks. It never returns configured paths or internal exception text.

Both responses use `Cache-Control: no-store`. They do not expose authenticated
account, storage inventory, or database content.

Unhandled v1 errors use `{ "error": { "code", "message", "requestId" } }`;
unknown v1 resources return `NOT_FOUND`. Invalid JSON and oversized request
bodies have stable error codes. The legacy `/api` contract keeps its string
`error` field for unhandled errors, and unknown API paths return JSON rather
than the frontend HTML. Internal exception messages, paths, tokens, and request
bodies are not included in centralized error responses or logs.

