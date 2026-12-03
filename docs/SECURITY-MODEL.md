# dumpbox Core security model (implementation status)

This document records the protections currently implemented in the isolated
Core workspace. It is not a production certification.

## Browser and request protections

- Baseline CSP disallows third-party scripts, objects, framing, and foreign
  form targets; same-origin scripts and the existing inline styles are allowed.
- Responses include `nosniff`, no-referrer, frame denial, and a restrictive
  Permissions Policy.
- Unsafe requests with cookie sessions require same-origin `Origin` or
  `Referer` host and scheme. Missing metadata is rejected when a session cookie
  is present. Origin-less native requests can use bearer device credentials.
- `DUMPBOX_COOKIE_SECURE=1` enables Secure cookies and HSTS; set it only when
  users reach dumpbox over HTTPS. No host proxy trust is enabled implicitly.
- The direct backend listener binds `127.0.0.1` by default. A wildcard bind
  (`0.0.0.0`, `::` or `*`) requires the explicit `DUMPBOX_ALLOW_WILDCARD_BIND=1`
  opt-in; invalid bind values fail at startup. The Docker image opts in only so
  container port publishing works, while `docker-compose.example.yml` publishes
  to host loopback and documents TLS reverse-proxy deployment. WebDAV Basic
  device tokens require HTTPS for any remote deployment.
- Every request receives an unguessable request ID in `X-Request-Id`.
- The optional Public Drop gateway applies its own restrictive CSP, frame
  denial, no-referrer, `nosniff`, and Permissions Policy headers to the room
  SPA and assets because those responses do not pass through the main server's
  response middleware.

## Authentication and authorization

- Browser sessions remain SQLite-backed, HTTP-only, SameSite=Lax, and expire
  after 30 days. Login failure windows and temporary blocks are persisted in
  SQLite and survive process restarts. Registration uses an atomic per-IP
  attempt budget that counts successful attempts too, so successful account
  creation cannot reset the registration abuse limit.
- Forwarded client IP headers are ignored unless `DUMPBOX_TRUST_PROXY` lists
  the exact proxy IPs/CIDRs. Wildcard trust is rejected; deployments must also
  prevent direct untrusted access to the backend listener when proxy trust is
  enabled.
- The isolated Universal Drop receiver ignores all forwarding headers unless
  `DUMPBOX_UDROP_TRUST_PROXY` explicitly lists loopback proxy hops. Malformed or
  ambiguous chains are rejected; limiter errors deny the request. Without a
  trustworthy distinct identity, public senders share a conservative bucket —
  no live Funnel header format is assumed.
- First-user setup is loopback-only unless `DUMPBOX_ALLOW_REMOTE_SETUP=1`, is
  bounded by a route-specific rate limiter, and checks setup completion before
  performing bcrypt. Once an administrator exists, setup is permanently closed.
- Configured session secrets shorter than 32 characters or matching obvious
  placeholder patterns are rejected with an actionable error that never echoes
  the secret. Deployment examples use non-deployable placeholders only.
- SMB configuration generation fails closed when no trusted interface can be
  resolved; an empty interface list is never emitted with `bind interfaces only = yes`.
  Legacy persisted `[]` is treated as automatic discovery.
- Login password input is limited to 1,024 characters for verification. Missing,
  non-string, and over-limit inputs are normalized to an empty candidate and
  still perform exactly one bcrypt comparison. Unknown accounts use the
  cost-matched dummy hash; disabled accounts are also compared before receiving
  the common invalid-credentials response. This bounds attacker-controlled
  bcrypt work without claiming constant-time behavior for the full request.
- When no valid `DUMPBOX_SESSION_SECRET` is configured, the persistent signing
  secret is opened through a no-follow descriptor under the canonical data
  directory. Symlinks and hard links are rejected; the file is restricted to
  mode `0600`, and first creation syncs both the file and directory entry.
- WebDAV lock-token hashes remain the authorization lookup; newly issued token
  values are separately stored as AES-256-GCM ciphertext, with a purpose-bound
  key derived from the stable session secret. A secret rotation or restore on a
  host with a different session secret prevents `lockdiscovery` from recovering
  ciphertext for still-active locks, while hash-based enforcement continues.
- Users can list their own browser sessions through opaque handles and revoke
  another or their current session. Password changes require a browser session,
  use an 8–1024 character new-password limit, and transactionally revoke sibling
  browser sessions while retaining the current session. Device tokens remain
  separately revocable.
- Device credentials contain 256 bits of random secret, are stored as SHA-256
  hashes, are labeled, listable and revocable, and return their secret only on
  creation. Legacy and v1 device credential create/revoke operations commit the
  credential change and success audit in one SQLite transaction. Both issuance
  routes require explicit scopes; authentication checks the route mapping,
  revocation and account enablement on each request. Migration
  10 narrows old broad `user` grants to file read/write and profile read.
  Administrator middleware rejects device principals. Device credentials
  cannot change account passwords or create/revoke WebDAV credentials; those
  actions require a browser session.
- Password verification for account changes and password gates for public
  shares, Notes, upload requests, and Drop Room code lookups use persistent
  SQLite throttling. Password-gated public links perform a bcrypt comparison
  for missing, malformed, over-limit, and incorrect candidates before returning
  the same rejection class; a deterministic regression checks the comparison
  path without timing measurements. This reduces a caller-input shortcut but
  does not claim constant-time behavior for the full HTTP request. Public
  upload-link submissions also use a separate persistent budget of 50 attempts
  per link and client address per 10 minutes, including links without passwords.
- File ownership checks remain enforced by the existing domain handlers.
- Managed folder-tree Trash and restore are owner scoped. Trash refuses trees
  with active file, folder, or bundle shares, stages active file bytes through
  the existing recoverable deletion area, and commits metadata plus its audit
  event in one immediate SQLite transaction. Restore validates the stored
  folder snapshot, checks current quota and destination conflicts, and commits
  recreated rows and its audit together. Folder Trash inventory reads also
  commit `folder.trash.list` before returning names and paths; if audit
  persistence fails, both legacy and v1 endpoints withhold the inventory.
  These changes do not make external host-root or out-of-band storage changes
  transactional.
- On Linux, Local Files browse/import walks each configured root using
  directory descriptors and `O_NOFOLLOW` for every path component. Imports
  stream from the pinned source descriptor, and browsing omits symlinks. The
  non-Linux fallback still checks canonical containment and opens the final
  item without following a final symlink; its ancestor-swap resistance needs
  platform-specific validation.

## Audit trail

The `audit_events` table records login success/failure, setup, account and
profile changes, device creation/revocation and owner inventory reads, WebDAV
credential creation and revocation, browser-session inventory/revocation,
user administration, native file and
folder mutations, owner share creation/revocation, successful public share
preview/download, Drop Room creation/view/upload/delete/expiry and room-file
access/deletion, LocalDrop create/join/signal/leave/expiry, Notes-share
lifecycle, upload-request lifecycle, storage root/feature/grant updates,
administrator user inventory and detail reads (audited with their read transaction),
administrator feature-setting and job inventory/detail reads (withheld if their
legacy administrator overview, user list, settings summary, storage-volume and
host-capability reads (withheld if their access audit cannot be saved),
and host-service status and storage-grant inventory reads (withheld if their
access audit cannot be saved), owner share and public-upload-link inventories
(withheld if their access audit cannot be saved),
provider inventory, health/content/write/copy/move/delete outcomes (keyed by
provider ID only where applicable, without host-relative paths), storage-move start,
completion, and failure outcomes keyed by the generated operation ID,
backup stream request, validated restore request before the durable restart
marker, restore initiation, restart requests,
logout, legacy file/folder mutation outcomes and content reads, and
administrator audit reads. Both legacy and v1 audit inventories use bounded
pagination, `no-store` responses, and fail closed if the read event cannot be
persisted. Managed-file Trash and restore commit their audit event with the
metadata transition and return `503 AUDIT_UNAVAILABLE` if the audit fails;
the filesystem move is rolled back so bytes and database state stay aligned.
Profile username/avatar updates commit their audit
rows with the mutation; password changes commit the password hash, sibling
session revocations, and both audit rows together; authenticated logout deletes
the session and writes its audit row in one transaction. Audit actor attribution
uses an explicit actor ID when supplied, otherwise the validated authenticated
principal (including scoped device tokens), then the browser-session user. This
keeps device-originated account actions attributable without persisting the
device bearer token. Legacy and v1 browser session revocations delete the
selected session row and record the success event in one transaction; failed
audit persistence rolls back revocation. For a current-session revoke, the
Express session-store cleanup follows the committed
database transaction. Local Files root and directory listings are withheld if
their access audit fails, and a local import commits its success audit with the
file row so audit failure removes the staged copy. Administrator session inventory is withheld unless its
access event is persisted. WebDAV credential inventory is also withheld with
`503 AUDIT_UNAVAILABLE` when its access audit cannot be persisted. Versioned administrator session endpoints use v1
envelopes and return `AUDIT_UNAVAILABLE` or `SESSION_REVOKE_FAILED` when their
audit operations cannot be committed. `GET /api/admin/audit` is admin-only and
paginated by descending event ID. Share and room audit events use internal row IDs;
bearer share tokens, Drop Room codes, passwords, device secrets, and raw
session IDs are omitted.
Private legacy and native-v1 file download/preview handlers now open a
root-confined no-follow descriptor and persist the access audit before sending
bytes. Audit failure returns 503 without starting the stream. Public single-file
share download claims and their access audit remain one transaction; public
preview audit is persisted before its securely opened stream is sent.
WebDAV GET/HEAD likewise uses a root-confined descriptor and records its read
audit before starting the stream; a failed read audit returns 503. Public
folder/bundle ZIPs now append secure descriptors and sanitize archive entry
paths rather than allowing Archiver to reopen filesystem paths.
Failed WebDAV credential inventory reads and invalid Basic-auth attempts return
503 when their audit event cannot be committed, rather than continuing as though
the required audit succeeded. Administrator NAS directory listings and content
reads are audited by configured root label before returning data; requested paths and contents are
not included in the event.
LocalDrop invitation codes and peer tokens are stored only as hashes or random
audit references. Migration 15 persists per-token poll and signaling request
windows; invalid peer sessions also use the persistent IP-based auth throttle.

Upload-link creation and revocation, and guest-upload file rows, commit their
success audit records in the same database transaction as the mutation. If
that audit insert fails, the link or file mutation is rolled back. Failed
password attempts retain their throttle increment and return a service error
when the failure audit cannot be persisted.

Administrator creation and revocation of host-path grants also
commit with their audit records. `/api/v1/meta` advertises `nasProviders` as
supported because the versioned provider and grant routes are mounted; this
capability does not imply SMB/NFS service provisioning.
Administrator service start/stop records an audited intent before asking the
host adapter to enqueue a systemd action. If the intent cannot be stored, the
host action is not attempted. Journal output is withheld when its access audit
cannot be persisted; failures after an action is queued are reported as an
audit error because the host-side action may already be in progress.
Administrator job cancellation commits pending-to-cancelled or running cancellation-request transitions with their audit events in one SQLite transaction on both legacy and v1 routes; an audit-write failure preserves the job state. Running work receives a cooperative AbortSignal and is not considered cancelled until its handler exits or its worker lease expires and recovery finalizes the request.
On Linux, granted directory walks and file opens traverse from directory file
descriptors with no-follow flags and verify both the provider root and the
granted prefix before reading. Directory listing scans at most 5,000 entries
and returns at most 1,000 per request. Other platforms retain path and inode
checks.

Configured host-root updates insert the audit event and save the settings
within a coordinated operation. Audit failure prevents the settings write; a
SQLite commit failure after the settings replacement triggers compensation to
the previous root setting. A restrictive recovery journal covers process
crashes and failed compensation across the separate SQLite and JSON stores.

A restrictive recovery journal records the old/proposed NAS-root settings and
request ID before this operation. After migrations and before storage roots
are loaded, startup checks whether the matching success audit committed. It
keeps the proposed roots when committed, restores the prior roots otherwise,
and stops on a third-party settings conflict while preserving the journal.

Legacy and v1 feature-setting mutations use the same coordinated pattern:
their success audit and JSON settings replacement run within one SQLite
transaction, with a restrictive journal covering the separate file store. If
the process stops before commit, startup restores the old feature values; if
the audit committed, startup completes the new values. Recovery changes only
the feature fields recorded in the journal and preserves unrelated settings.

Audit outcomes are stored in the schema's stable `success`/`failure` vocabulary.
Unknown non-null outcomes such as `unsupported` fail closed to `failure`; they
must never be recorded as successful operations.

Audit coverage remains incomplete: aborted requests that never finish a
response and several legacy handlers still need review. Storage moves record a
durable start event before copying and refuse to start if that event cannot be
written. Completion/failure is recorded afterward; if that terminal event
cannot be saved, the move status reports `AUDIT_UNAVAILABLE` while preserving
the committed storage path. A completed filesystem/settings move is not
reversed solely because its terminal audit write fails.
Unauthenticated WebDAV requests are rate-limited per client IP and failed
attempts are audited with a generic endpoint target, never the requested path
or supplied credentials. Blocked retries are not individually audited to avoid
turning throttled traffic into unbounded audit writes. Some handlers log
and suppress audit-storage errors; durable transactional audit behavior is not
uniform. Audit retention is a bounded daily maintenance job: it retains
365 days by default and each pass removes at most 10,000 older rows; larger
backlogs drain over later passes. The window is configurable with
`DUMPBOX_AUDIT_RETENTION_DAYS` (30–3650 days, default 365); changing it requires
a restart. Tamper-evident export is not implemented.

## Remaining security work

- The browser application still uses legacy API routes and has no formal
  double-submit CSRF token contract. Origin validation protects browser
  requests that include browser origin metadata; deployment behavior must be
  checked behind each supported reverse proxy.
- CSP and HSTS need real-host browser validation, including LocalDrop and
  public Drop Room pages.
- Device credentials have separate `rooms:read` and `rooms:manage` scopes;
  authored route-policy and integration regressions remain unrun. Full
  route-map/lifecycle review and a separate device-auth rate policy need
  additional review.
- Persistent throttle rows are pruned opportunistically; a scheduled retention
  job and abuse-load validation remain.
- No external penetration test, reverse-proxy certification, or host hardening
  review has been performed.


SMB access is provisioned per enabled dumpbox account (share
`dumpbox-<username>` → `<storage>/active/u<id>/`, or → `<view-root>/u<id>/`
when the virtual filename view is enabled); disabled, deleted, and
unknown accounts have no share, and generated Samba configuration never uses
guest access. Credentials are entered once through the host `smbpasswd`
provisioning command (never persisted by dumpbox; the app keeps only a
revocation queue). WebDAV credentials are one-time tokens stored as hashes and
revocable. The data-migration engine publishes files with no-replace atomic
links, verifies SHA-256 before cutover, and refuses rollback when the
destination no longer matches the verified content.
