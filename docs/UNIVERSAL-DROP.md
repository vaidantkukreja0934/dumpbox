# Universal Drop

Universal Drop receives files from any device with a modern browser. The sender needs no dumpbox account, no app installation and no Tailscale membership. It is a first-class destination in the dumpbox sidebar, separate from Shares (send files already in dumpbox) and Local Drop (device-to-device transfers on the local network).

> Anyone with an active receiving link can upload to that session, subject to the session's file count, size and expiry limits. Treat a link like a password: share it only with the intended sender and revoke it afterwards.

## Status in this source tree

The feature is implemented in source and verified in container deployments
against the receiver process. **Public exposure is operator opt-in:** the
local receiver binds to `127.0.0.1` and the Tunnel provider is set to `none`
by default. A public link is only generated when an administrator configures
an HTTPS public base URL and exposes the receiver port (for example through a
Tailscale funnel or a reverse proxy); dumpbox never guesses a Tailscale
hostname or fabricates a URL. The README screenshot shows the UI's
connected-state banner for illustration; it is not evidence that a public
endpoint was enabled or tested while building this source tree.

## Architecture

| Component | Process / port | Purpose |
| --- | --- | --- |
| dumpbox app | `backend/server.js`, default `127.0.0.1:3070` | Authenticated owner UI, `/api/universal-drop` session API. |
| Universal Drop receiver | `backend/universal-drop-receiver.js`, default `127.0.0.1:3073` | Standalone Express app, the **only** service a tunnel should target. |
| SQLite database | `data/dumpbox.db` (same DB, WAL mode) | Session/link records and incoming file metadata. |
| Staging area | existing `STORAGE/active` directory | Uploaded bytes are held as `.dumpbox-upload-pending-<ts>-<hex>` files until accepted. |

The receiver is a separate process with its own Express app. It does **not** mount the main application, does not proxy to it and has no session, admin, Shares, Files or SMB/WebDAV routes. It cannot call administrative APIs or read arbitrary user storage. It only reaches the database tables needed for receiving.

### What is public

When a tunnel is configured, only these receiver routes are reachable from the public base URL:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/u/health` | Liveness probe; no link or data required. |
| `GET` | `/u/:token` | Standalone sender page for one receiving session. |
| `GET` | `/u/:token/info` | Session limits and remaining capacity for that token. |
| `POST` | `/u/:token/files` | Multipart upload to that session (`files`, optional `senderName`). |

Everything else returns `404`, including `/`, `/admin`, `/api/*`, `/files/*`, `/request/:token` (legacy upload links) and `/r/*` (Drop Rooms). The receiver sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a strict CSP, `Cache-Control: no-store`, and HSTS when `DUMPBOX_COOKIE_SECURE=1`.

The public sender cannot browse dumpbox, sign in, list files, open Shares, reach Server Admin or reach Local Drop.

### Token and storage model

- Tokens are 32 cryptographically random bytes, base64url encoded (43 characters). Only a SHA-256 hash is stored in `token_hash`; an AES-256-GCM sealed copy in `token_sealed` lets the owner display the QR/link again (sealing key derived from the dumpbox session secret). If the secret rotates, old sealed links cannot be displayed and must be recreated.
- Sessions expire, can be revoked immediately and can be limited to a single transfer or multiple transfers.
- Uploaded bytes land in the existing staging area under random server-side names. They are **not** added to Files/DUMP until the owner accepts them. Accepting uses the normal dumpbox `commitUploadedFiles` service (quota check, disk-space check, per-user subtree, duplicate display-name handling). Rejecting or deleting removes the staged bytes. Duplicate uploaded filenames remain distinct on disk.
- Quarantine accounting: pending bytes are added to the user's quota check by the receiver, because the normal quota query does not count staged files. Expired, revoked, closed or abandoned pending files are cleaned up automatically (on receiver start and hourly; grace 7 days for pending rows, 24 hours for orphaned staged files).
- All upload metadata is validated server-side: filename normalization removes paths and control characters, MIME type is derived from the extension, Content-Length is checked before streaming, multer limits file size/count/fields, the Origin/Sec-Fetch-Site is checked for cross-site abuse, and per-session/per-address rate limits apply.

### Database changes

Migration `35` adds:

- `universal_drop_sessions` — owner, token hash/seal, label, creation/expiry/revocation/closure, single-vs-multiple transfer, file/total byte limits, received bytes/count.
- `universal_drop_files` — session, owner, staged name, original name, size, MIME, sender name, status (`pending`/`accepted`/`rejected`/`failed`), resulting `files.id`, timestamps.

No existing table or Share record is changed. The legacy public upload-link API (`/api/public/upload-requests/*`, `/request/:token`) and its database rows are preserved; only the obsolete Settings control was removed.

## Local versus public receiving

- **Local Drop** remains a local-network WebRTC feature. Its server routes are not exposed by the receiver and nothing about it changes.
- **Universal Drop, local mode:** the receiver runs on `127.0.0.1:3073`. A receiving session can be created while public receiving is disabled; the owner can open the sender page on the same machine or share it over an already trusted private network (for example Tailscale Serve at a `/u` path). dumpbox will not display a public URL unless one is configured.
- **Universal Drop, public mode:** an HTTPS tunnel forwards only `/u/*` on a public hostname to the receiver. Nothing else on the dumpbox host is exposed.

## Tailscale Serve versus Funnel

- **Serve** exposes a service only to devices on your tailnet. It is private and does not require Funnel permission.
- **Funnel** exposes a service to the public internet over HTTPS. It requires Tailscale ≥ 1.38.3, MagicDNS, HTTPS certificates and the `funnel` node attribute; only ports 443, 8443 and 10000 are used. The same port cannot be both Serve and Funnel.
- **No router port forwarding is needed.** Funnel creates an outbound connection from the machine to Tailscale; no inbound WAN rule is required.
- The existing Tailscale Serve endpoint and its port must not be changed. Funnel must point at the isolated receiver on `127.0.0.1:3073`, never at the main app on port 3070.

## Enabling public receiving (opt-in)

1. Start the receiver. It is a separate process:

   ```sh
   npm run start:receiver
   # or: node backend/universal-drop-receiver.js
   ```

   Override the listener with `DUMPBOX_UNIVERSAL_DROP_PORT` / `DUMPBOX_UNIVERSAL_DROP_HOST`. Keep the host `127.0.0.1` unless you know exactly what you are doing; do not bind it to `0.0.0.0` for public access.

2. In **Server Admin → Services**, enable **Universal Drop** and set the limits (max file GB, max total GB, tunnel provider and public base URL). The public base URL must be an HTTPS origin only, e.g. `https://<machine>.<tailnet>.ts.net` — no path, query, fragment or credentials. dumpbox normalizes it to its origin and probes `<origin>/u/health` to show online/offline.

3. Configure the tunnel out of band. For Tailscale Funnel, after reviewing Tailscale's requirements and its effect on your tailnet:

   ```sh
   tailscale funnel --bg --set-path=/u http://127.0.0.1:3073/u
   tailscale funnel status
   curl https://<machine>.<tailnet>.ts.net/u/health   # adapt the port to your Funnel handler (443 or 8443)
   ```

   `--set-path=/u` limits the public path prefix to the receiver's routes. The target includes `/u` because Funnel strips the configured path prefix before forwarding; targeting bare port 3073 yields receiver-level 404s. You must set the Tailscale Funnel permission yourself; dumpbox does not run `tailscale` commands and never changes live networking.

4. Create a receiving link in **Universal Drop**. The QR code and Copy button use the generated public URL. Verify the link from a device outside your network before relying on it.

No public endpoint is created until steps 1–3 are done by the administrator. The UI reports "public receiving disabled", "endpoint not configured" or "endpoint offline" when appropriate; the link/QR is shown only when a base URL is configured.

### Disabling and revoking

- Turn off public receiving in **Server Admin → Services** (`universalDropEnabled: false`). Existing links stop resolving.
- Remove the public path with `tailscale funnel --https=443 --set-path=/u off` (or `tailscale funnel reset` to remove all Funnel configuration). This does not touch Serve.
- Revoke a single link from **Universal Drop → Revoke link**. Revocation is immediate: subsequent info requests return 404 and uploads return 410; pending files in that session are deleted. Use **Delete all pending** to clear that session's queue without revoking the link.
- Session expiry is absolute from creation time. Single-transfer sessions close automatically after the first accepted upload batch.

## Limits and quota

- Administrator limits: `universalDropMaxFileGb` (default 2) and `universalDropMaxTotalGb` (default 10), range 1–1024. Total must be ≥ per-file.
- A session can request lower values but never higher than the administrator limits.
- The receiver enforces at most 20 files per request, ≤ 200 characters for `senderName`, a streaming per-file size limit, a per-session total cap, Content-Length pre-checks and request timeouts.
- Disk free space and the owner's dumpbox quota are checked when files are accepted into the library; pending quarantine bytes are included in the receiver's quota check so a sender cannot reserve unlimited space.

## Adding another tunnel provider

Tunnel providers are catalogued in `backend/core/universal-drop-tunnel.js`. Each entry supplies a label, a health path and administrator-facing setup steps. The owner API uses `universalDropTunnel` only for display and the `publicBaseUrl` probe; receiving logic is provider-agnostic. To add a provider, add a catalog entry with its setup instructions and validate its value in `server-settings.js` and `admin-settings.js`. Do not add code that starts or mutates the tunnel: the operator configures it.

## Troubleshooting

| Symptom | Cause / action |
| --- | --- |
| "Universal Drop is not available on this server" / `API resource not found` | The running backend predates the Universal Drop route (`backend/server.js` must register `core/universal-drop`). Rebuild dumpbox and restart the backend, then retry from the Universal Drop page. |
| "Public receiving is disabled" | Enable Universal Drop in Server Admin → Services. |
| "Endpoint not configured" | Set an HTTPS public base URL (origin only) in Server Admin → Services. |
| "Endpoint offline" | Receiver not running, tunnel not configured, or `/u/health` unreachable. Check `curl http://127.0.0.1:3073/u/health` and the tunnel's public health URL. |
| Upload returns 410 | Link revoked, expired, closed or session already used. Create a new link. |
| Upload returns 413 | File or session total limit exceeded, or the owner's quota/disk is full. |
| QR/link missing after a secret rotation | The sealed token can no longer be opened. Revoke the old session and create a new one. |
| Sender page shows no picker | CSP or browser issue; open the link in a current Chrome, Safari, Firefox or Edge browser. |
| Files not visible in dumpbox | Incoming files stay quarantined until you press Accept on the owner page. |

## Security limitations

- Link possession is the only sender authentication. There is no sender identity verification beyond the optional free-text name; do not expose a link you do not trust.
- The receiver trusts the configured public base URL for link generation. A wrong base URL produces a link that does not work; dumpbox probes health but cannot prove that the path is correctly routed.
- Uploaded content is never executed by dumpbox, but it is stored on disk. The owner should scan unexpected files before opening them.
- A Funnel configuration on the host is a system-wide Tailscale setting. Review it with `tailscale funnel status`; dumpbox neither creates nor removes it.
- The bearer token is part of the public URL path. TLS and `Referrer-Policy: no-referrer` limit exposure, but reverse-proxy access logs can still record it. Redact or disable request-path logging for `/u/` on the public ingress.
- The sealed token copy is encrypted with a key derived from the dumpbox session secret. It is bound to the token hash so a database row cannot be copied between sessions, but a compromise of both the database and that secret can recover links. Treat links as secrets; proxy log redaction and prompt revocation are required.
- Universal Drop mutation audit events are best-effort: if audit storage is unavailable the transfer still completes and the error is logged. Operators must monitor audit-write errors; this is an explicit exception to the fail-closed audit policy used by most other mutations.
