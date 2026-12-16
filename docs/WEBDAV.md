# WebDAV connection and protocol notes

dumpbox exposes WebDAV at `/webdav/`. In the default deployment, connect to
`https://<dumpbox-host>/dumpbox/webdav/` through the TLS reverse proxy. The
backend's default port is 3070; deployments must use the public HTTPS origin
and preserve the `/dumpbox` prefix configured by the proxy. Development uses
the Vite URL printed by `npm run dev`, with the same `/dumpbox/webdav/` path.

WebDAV uses HTTP Basic authentication with the dumpbox username and a separate
WebDAV credential. Create the credential while signed in through the browser
session at `POST /api/webdav/credentials` with a label, or
`POST /api/v1/webdav/credentials` with a label. The generated token is returned
once; use it as the Basic password. The user's browser password is not the
WebDAV password. Credential hashes are stored, revocation takes effect on the
next request, and a revoked or disabled account cannot authenticate. Do not
put credentials in a URL or logs. Revoke lost credentials with the owner-scoped
credential delete route.

In v1.1.3, WebDAV DELETE uses the same Trash-aware lifecycle and SMB-view
tombstone notifications as the web file manager. Deleting a file moves it to
DumpBox Trash instead of leaving an SMB-view hardlink that can be rediscovered
as a new upload. If multiple active metadata rows represent the same logical
name for the authenticated user, DELETE trashes all of those active copies.
Restoring from Trash remains the recovery path; permanent deletion follows the
normal Trash retention/permanent-delete lifecycle.

For downloads, v1.1.3 makes PROPFIND, HEAD and GET use consistent physical-file
size, modification-time and ETag validators. This matters for clients that use
random-access reads or Range/If-Range requests immediately after listing a
file. A successful DELETE should make the target URL unavailable (404) on
subsequent GET/HEAD/PROPFIND requests, unless a new resource is subsequently
created at that URL.

Supported verbs advertised by `OPTIONS` are `PROPFIND`, `GET`, `HEAD`, `PUT`,
`MKCOL`, `DELETE`, `MOVE`, `COPY`, `LOCK`, and `UNLOCK`. `PROPFIND`
responses include `D:displayname` set from the file's user-facing name, so
clients show the same names as the web UI. Listing supports
`Depth: 0` and `Depth: 1`. Persistent write locks support shared and exclusive
scopes, depth 0 and infinity, refresh, bounded expiry, and lock-null resources.
Overlapping shared locks can coexist; modifying a locked resource requires all
applicable lock tokens. An overlapping exclusive lock conflicts. WebDAV writes
use the account file namespace, quota accounting, managed storage confinement,
trash lifecycle, and audit service. A collection DELETE checks active shares and
all descendant lock tokens, moves active child files to Trash, removes the
collection rows, and keeps trashed file rows available for recovery. Restoring a
file recreates any missing folders along its original path.

`PROPFIND` responses advertise the supported write-lock scopes and return
active applicable locks through `lockdiscovery`. New tokens are stored as
AES-256-GCM ciphertext using a key derived from the persistent session secret;
the database keeps the token hash for authorization checks. Keep
`DUMPBOX_SESSION_SECRET` stable so active encrypted lock tokens remain
discoverable after a restart. If ciphertext cannot be decrypted (for example,
after a secret change or data corruption), `PROPFIND` returns 503; the lock
continues to protect writes by its stored hash, so restore the original secret
or allow the lease to expire before removing the lock record. Leases created before migration 17 contain only
hashes and cannot be reconstructed for `lockdiscovery`; while such a lease is
active, `PROPFIND` returns 503 rather than falsely reporting the resource as
unlocked. The lease continues to be enforced using tokens held by clients
until it is released or expires. Delete
of a collection with an active share returns `409` until its links are revoked
or expire. MOVE and COPY accept `Overwrite: T` by default and `Overwrite: F`
to refuse an existing destination. Collection replacement checks active shares
and all descendant lock tokens, stages old files through Trash, and commits the
destination metadata change with the MOVE/COPY operation; a failed operation
attempts to restore the previous files. Focused failure and recovery regressions
are authored but unrun.

This is the DumpBox application protocol surface. WebDAV device access was
completed and confirmed by the release operator; full interoperability with
every third-party DAV client is not claimed.
