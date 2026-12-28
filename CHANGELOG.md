# Changelog

## [1.1.4] — 2026-12-28

Source-level maintenance release on v1.1.3. No schema migration, no data
conversion, and no new server or desktop binaries are published — existing
v1.1.3 installations continue running without changes.

- **Session management.** Settings → Security → Manage sessions lists active
  sessions, marks the current session, shows expiry information, and allows
  individual revocation or revoking all other sessions without signing out of
  the current device. Administrator endpoints for viewing and revoking a
  user's sessions are integrated into the existing session endpoints.
- **ZIP download deduplication.** `uniqueArchiveEntryName` guarantees
  collision-free ZIP entry names across `/api/files/zip` and share downloads.
  Duplicate names receive deterministic suffixes (e.g. `report (1).pdf`) while
  preserving extensions, folder structure and case-insensitive Windows safety.
- **Documentation.** Release docs updated to identify v1.1.4 as the current
  release; build instructions and testing evidence clarified.
- **Rust security audit.** `cargo audit` added to CI against both Cargo
  lockfiles; `zbus` upgraded 6.8.0 → 6.9.0 (fixes RUSTSEC-2026-0724).
  `rand` is not upgraded to 0.10 due to dependency constraints with
  `num-bigint-dig` and `oo7`.
- **CI.** Security audit job added; all 7 checks pass on push and pull request.

## [1.1.3] — 2026-12-16

Bugfix release on v1.1.2: no schema migration, no data conversion, and the
same accounts, files, settings, storage paths and session secret remain
valid. The database schema itself is unchanged (the SMB-view link/tombstone
tables shipped in v1.1.2 are reused as-is).

- **WebDAV deletion resurrection fixed.** The WebDAV file lifecycle was
  created without the SMB-view hooks (`onTrashStart`/`onTrashed`/
  `onPermanentDelete`), so a file deleted over WebDAV left its SMB-view
  hardlink behind and the next view sync re-adopted it as a brand-new
  upload — the file appeared to come back after closing and reopening the
  file manager. WebDAV now passes the same hooks the API lifecycle uses.
- **Duplicate rows handled.** WebDAV DELETE now trashes every active copy
  of the requested logical filename for that user instead of only the
  first row (`LIMIT 1`); trash copies in the Trash folder can no longer
  shadow a live duplicate after a restore.
- **First-download metadata fixed.** PROPFIND previously reported
  `created_at` and no ETag while GET/HEAD derived validators from the
  physical file, so a client's first random-access read could be served
  the wrong validator set. PROPFIND now reuses the same physical-file
  validators (`weakEtagForStat`, real mtime, real size) as GET/HEAD, and
  `DAV:displayname` emission is preserved.
- **Folder Trash is tombstone-protected.** `folder-lifecycle` now accepts
  the same SMB-view hooks: trashing a folder tombstones every staged
  file inode before the metadata commit, restores notify the view, and
  folder-trash expiry permanent-delete tombstones are recorded — trashed
  folder contents can no longer reappear as new SMB-view uploads.
- **SMB adoption size reconciliation.** Two production files adopted over
  SMB while their writer was still flushing recorded prefix sizes
  (1 MiB / 0 bytes) that never corrected themselves (`sizeMismatch` in
  the storage integrity check). Adoption now records the post-rename
  size and later syncs reconcile `files.size` with the physical file.
- **Proxy PROPFIND fix carried into the release source.** `PROPFIND` is a
  read-only method and is no longer classified as a mutation by
  `sameOriginMutations`, which previously rejected every PROPFIND behind
  a TLS-terminating proxy with 403 "Access was denied".
- **Version alignment.** Root, frontend and native package metadata,
  Tauri configuration, Cargo metadata, the Debian changelog, server
  version declarations (`backend/server.js`, `backend/core/db.js`), the
  Docker image label and Compose defaults all report 1.1.3.

## [1.1.2] — 2026-12-03

Incremental update on the v1.1.1 release: no schema migration, no data
conversion, and the same accounts, files, settings, storage paths and session
secret remain valid. Desktop client packages and the server SMB-view fix ship
together; existing installations keep their server address and login.

- **Lowercase launcher branding.** The Debian and AppImage launcher templates
  now use `Name=dumpbox` and `StartupWMClass=dumpbox` (previously
  `Name=DumpBox` / `StartupWMClass=Dumpbox`). The AppImage artifact is renamed
  to `dumpbox-<version>-x86_64.AppImage` to match the product name. The
  executable name (`dumpbox`), package identity (`dumpbox-client`) and the
  official black-and-white cube icon are unchanged.
- **PDF fullscreen parity.** The desktop webview assets are rebuilt from the
  shared frontend and now include the v1.1.1 PDF viewer fixes: working
  fullscreen via the Fullscreen API and an expanded in-page fallback when
  fullscreen is unsupported or blocked, plus the earlier PDF rendering
  reliability fixes. No server-side dependencies were introduced.
- **Version alignment.** Root, frontend and native package metadata, Tauri
  configuration, Cargo metadata and the Debian changelog all report 1.1.2.
- **Desktop release assets.** `dumpbox-client_1.1.2_amd64.deb` and
  `dumpbox-1.1.2-x86_64.AppImage` with `SHA256SUMS`.
- **Server SMB virtual-name view restored.** The v1.1.1 server image shipped
  without the `smb-view` engine even though the host-side SMB configuration was
  already in place (`DUMPBOX_SMB_VIRTUAL_NAMES=1`, `DUMPBOX_SMB_VIEW_ROOT`,
  share rooted at the view, `smb_view_links`/`smb_view_tombstones` tables, view
  marker). This release restores the server code to match the verified
  production implementation: files written via SMB appear in the web interface
  with their original names, and web uploads, renames, moves, trash, restore
  and permanent deletion are mirrored into the share in real time. See
  `docs/SMB-VIRTUAL-NAMES.md` and `docs/UPGRADE-1.1.2.md`.
- **Version alignment.** Server version declarations (`backend/server.js`,
  `backend/core/db.js`), the Docker image label and Compose defaults report
  1.1.2, matching the published source manifest.

## [1.1.1] — 2026-12-03

Incremental update on v1.1.0: no schema migration, no data conversion, and the
same accounts, files, settings, storage paths and session secret remain valid.
The server updates in place; the browser client is served by the server.

- **SMB virtual filenames.** An opt-in hardlink view (`DUMPBOX_SMB_VIRTUAL_NAMES=1`,
  `DUMPBOX_SMB_VIEW_ROOT=/storage/smb-view`) exposes human-readable names in the
  Samba share instead of generated stored names. The physical tree and database
  remain authoritative; the view is rebuilt from them. SMB uploads, renames,
  moves and deletions are reconciled into the database, and SMB deletion now
  moves the file into DumpBox Trash so restore and retention work. Cross-user
  isolation, tombstones and a bulk-deletion guard protect against resurrection
  and accidental mass deletion. See `docs/SMB-VIRTUAL-NAMES.md`.
- **WebDAV display names.** PROPFIND responses include `D:displayname` with the
  original filename, and MOVE is no longer reverted by the SMB view sync.
- **PDF viewer reliability.** Fixed the blank application after opening a PDF
  (missing React `Suspense` import) and pinned `pdfjs-dist` 4.10.38 with a
  compatibility path for browsers that lack `Uint8Array.prototype.toHex`.
- **PDF fullscreen.** The fullscreen control now uses the browser Fullscreen API
  and expands the viewer and document, not just the toolbar. Escape exits
  fullscreen without closing the viewer; a second Escape closes it. Unsupported
  or blocked fullscreen falls back to an expanded in-page viewer. The layout
  resizes correctly on entry and exit, including mobile toolbars.
- **Media preview fallback.** Video and audio previews show an explicit message
  and a working download button when the browser cannot play the file.
- **Regression coverage.** Added SMB view, WebDAV, upgrade/rollback and
  real-browser PDF/fullscreen tests, including desktop and mobile viewports.

## [1.1.0] — 2026-12-02

Incremental update on v1.0.0: no schema change, no data migration required, and the same session secrets, data/storage paths, accounts and files remain valid after upgrading. Server upgrade support: `./upgrade.sh` migrates a v1.0.0 installation to the v1.1.0 image tag automatically (a custom pinned image is left untouched). No automatic client updater exists; desktop clients are updated by installing the new package over the previous one.


- **PDF preview:** PDFs now open inside DumpBox using a locally bundled PDF.js viewer (page navigation, zoom, fit-width, download, streamed via the authenticated preview endpoint). The previous sandboxed `<iframe>` caused browsers to hand PDFs to an external viewer; that path is gone for in-app and public-share PDF previews. PDF.js and its worker are lazy-loaded, so startup cost is unchanged. No external service receives file data.
- **Nested folders:** category tabs (Photos, Videos, Audio, Docs) now search the current folder and all its descendants via a shared `folderInSubtree()` helper. Opening a file that is not in the currently displayed list no longer fails silently. Verified with spaces and special characters in folder names and at two nesting levels.
- **MIME detection:** uploads carrying `application/octet-stream` are identified from file signatures (including HEIC mislabelled as `.jpg`); MIME is inferred consistently for multipart uploads, WebDAV PUT and local imports. Preview/download responses use the corrected MIME type. Missing files in existing records were backfilled once (metadata-only) without touching physical files.
- **Regression tests:** `scripts/test-mime-infer.js`, `scripts/test-pdf-preview.sh` (incl. public-share preview and revocation), `frontend/tests/pdfviewer.test.jsx`, `frontend/tests/foldertabs.test.jsx`, `frontend/tests/kindof.test.jsx`.

## [1.0.0] — 2026-11-30

First public release, published 2026-11-30 as tag `v1.0.0`. The entries below define
the 1.0.0 release boundary and describe changes included in the prepared source
tree and packages. Historical development notes after this entry are retained
as pre-1.0.0 engineering history; no automatic update channel exists.

- Folder copy now honours an explicitly chosen destination while preserving the
  original default of copying beside the source.
- WebDAV device-password creation returns the credential ID so the one-time
  secret panel reflects revocation correctly.
- Bundle-share downloads are saved with a `.zip` extension.
- Appearance writes that lose an optimistic-concurrency conflict now adopt the
  authoritative server profile instead of silently discarding it.
- Desktop icons regenerated from the official black-background, white-cube
  artwork (no colour, gradient or decorative border).
- Server ZIP documentation and combined checksum manifest corrected.
- Licensing: the project is MIT. The GPL-3.0-only session store and the
  `error@4.4.0` attribution gap were removed; project-owned MIT code preserves
  session handling and DOCX export. See `docs/LICENSE-DECISION.md`.
- Client packages rebuilt from the final lockfile-pinned source tree with
  deterministic webview assets. See `docs/reference/CLIENT-PROVENANCE.md`.
- Desktop integration helpers moved to `deploy/desktop/`.
- Full isolated suite: 43/43 test files and 319/319 tests, plus dist drift.

## Pre-1.0.0 development — 2026-11-18 (SMB status truthfulness + internal namespace repair)
- SMB host status is now derived from real host evidence (Samba package/service,
  main config include line, fragment presence, Unix account mapping, passdb
  probe) instead of only the application enable journal. `summarizeStatus` in
  `backend/core/smb-enable.js` distinguishes: disabled, unknown, samba-missing
  (with package-manager suggestion), host-unavailable, service-stopped,
  config-missing, config-not-applied, account-missing, operational (journal
  applied) and operational-external (host deployed outside dumpbox, e.g.
  `scripts/prod-smb-apply.js` — no longer falsely “Needs setup”). Passdb
  verification boundaries are reported honestly (with the evidence category), never
  guessed. The Admin Console renders the backend-reported label, tone, detail
  and next action.
- The internal `@smb` storage namespace no longer leaks into the user
  interface: `backend/core/folders.js` filters `@smb` and `@smb/…`
  pseudo-roots from folder listings, All Folders, and mutation routes
  (rename/move/copy/delete/trash/restore return 400), the v1 folders CTE and
  v1 shares reject them, and legacy `@smb` file rows still surface at the
  root of Files (viewable/downloadable). No rows or files are deleted; SMB
  reconciliation behavior is unchanged.
- SMB add-user form: four children now sit in a deliberate responsive grid
  (3+action columns, wraps on ≤767px), inputs keep full width, the Add action
  is never compressed, labels/validation/focus retained, passwords stay masked
  and never persist.
- Tests: new `scripts/test-internal-namespace.js` (16 checks), SMB enable
  suite extended to 98 checks (12 new status cases), `smb-card.test.jsx`
  extended to 17 (external-deploy enabled state, backend reason label, field
  order/type, CSS grid contract); full isolated suite green (frontend 32
  files/249 tests, backend all, dist drift 13/13).

### 2026-11-17 — frontend bugfix workstream (pre-1.0.0 development line)
- Service state is now classified once and shared by Overview, Services and
  Maintenance: managed-active / healthy-outside-systemd (warn, never red) /
  unhealthy / service-unavailable / manager-unavailable. Healthy backends never
  show a red failure indicator and Start is never offered when it could create a
  second instance on the same port.
- Activity/Background jobs table: friendly job labels (technical id secondary),
  "Scheduled" status with start-time tooltip for future-dated pending jobs,
  readable attempts/updated/detail columns, job table responsive styling and
  longer detail ellipsis; loading/empty/error/refresh states unchanged.
- SMB readiness pills integrated with backend account/passdb prerequisites
  (Unix missing / root rejected / ready / provisioning required / needs host
  check); provisioning is only prompted when the backend confirms it is
  required; passwords never exposed.
- New tests: `frontend/tests/admin-jobs.test.jsx` (labels, scheduled state,
  cancel gating), extended `service-status.test.jsx` (shared classification
  categories) and `smb-card.test.jsx` (readiness states).

## Pre-1.0.0 development — 2026-11-17 (SMB source repair)
- Empty “Trusted interfaces / networks” now means automatic discovery and
  persists (`normalizeInterfaces` returns automatic mode; settings validation
  accepts `[]`). New operator CLI `scripts/set-smb-interfaces.js` manages the
  setting through the product settings store (atomic temp-write + fsync) — no
  manual JSON editing.
- Unix account mapping is case-insensitive everywhere: configured dumpbox
  usernames resolve to canonical `/etc/passwd` accounts (e.g. `example-user` →
  the canonical Unix login name) for account checks, generated share `valid users`, and
  provisioning commands; root/unknown accounts are rejected. Samba passdb
  probing exposed (`probePassdb`) with an honest “needs authorized host check”
  state when running unprivileged.
- `scripts/prod-smb-apply.js` generates canonical per-user shares using the
  validated forced identity only; `--dry-run` shows resolved user/group,
  interfaces, storage ownership, fragment preview, and testparm result.
- Admin Console: per-user SMB host-account status pills distinguish Unix account
  missing / root rejected / Samba account ready / provisioning required /
  password status needs host check; provisioning prompts only for accounts known
  to lack a passdb entry.
- Tests: `scripts/test-smb-source-repair.js` (settings persistence/CLI,
  case-insensitive mapping, passdb probe, frontend payload contract), updated
  `test-smb-config.js` automatic-mode expectations; full isolated suite green.

## Pre-1.0.0 development — 2026-11-17 (SMB deploy-defect corrections)
- Forced Samba account never derived from the invoking euid anymore: new
  `backend/core/smb-account.js` resolves the configured SMB user against
  `/etc/passwd` (exact → lowercase), rejects root/unknown/mismatched
  UID:GID, and validates storage-subtree ownership; used by
  `scripts/prod-smb-apply.js` and the Admin enable/conf-preview routes
  (409 `SMB_RUN_USER_UNRESOLVED` on failure). Fixes `force user/group =
  root` seen when running the deploy tool under pkexec.
- Trusted-interface auto-selection now uses interface identity/state, not
  blanket RFC1918 classification: loopback always; physical `en*/wl*/eth*`
  private addresses; Tailscale interface addresses when present; Docker
  (`docker0`, `br-*`, `veth*`) and virtual (`virbr*`, `vmnet*`, `tun*`,
  `tap*`, `podman*`) interfaces and public addresses excluded. Explicit
  trusted overrides remain honored.
- New regression tests: `scripts/test-smb-account.js` (9 checks),
  `scripts/test-smb-interfaces.js` (9 checks), wired into
  `scripts/test-isolated.sh`; `test-smb-enable.js` now seeds a real SMB
  user/account for route coverage (86 checks).

## Pre-1.0.0 development — 2026-11-17
- SMB logical folder view: physical layout now mirrors the logical model —
  per-user share exposes `DUMP/` (temporary Dump storage, flat) and `FILES/`
  (organized cloud files, nested by folder path); internal identifiers
  (`@dump`, `@smb`, `u<id>`) are never exposed. Single copy, no symlinks, no
  Samba config changes.
- Path resolution is folder-aware everywhere (`storage-ownership.js`); folder
  create/rename/move/delete mirror physical dirs (best-effort); reconciler
  understands the DUMP/FILES containers; WebDAV PUT/COPY/MOVE mirror physical
  files and folder trees (fixes overwrite MOVE + missing parent dirs); trash
  stays flat; legacy→subtree migration targets logical paths.
- New/updated tests: test-storage-layout.js (new), test-storage-integrity.js
  (containers + flat trash), test-migration-admin-api.js (logical dest),
  test-webdav.js (overwrite MOVE) — all green; real Samba sandbox round-trip
  asserts DUMP/FILES root.
- Production migration script `scripts/migrate-smb-logical-layout.js`
  (dry-run: 17 moves + 14 flat-original quarantines, 0 errors) — NOT applied,
  awaits approval.
- An earlier attempt to keep move/copy storage consistent with the logical
  folder (`managed-file-store.relocateOwned` via `file-metadata-service`,
  with the folder column added to shares and bundle zips and to local
  imports) fixed the 404 "File data not found"/"shared files no longer
  available" regressions seen at the time. A remaining content-download
  regression after move/copy was fixed in this source tree by requiring a
  complete owned row (logical folder) for every storage resolution and by
  adding `folder` to the v1 content/preview queries. Local automated
  verification passes (`scripts/test-file-path-resolution.js`, 8/8 SHA-256
  checks, plus the full isolated suite); VM and human verification remain
  pending and it stays a release-blocking manual test in
  `docs/MANUAL-ACCEPTANCE-PLAN.md` (section F).

## Pre-1.0.0 development — 2026-11-17
- SMB provisioning script generator repaired: single-quote shell wrapping (shq) for all interpolated values, awk-based include-line matching (no regex path embedding), sh -n syntax gate before any elevation. Regression suite extended to 85 checks (paths with spaces/quotes, syntax parsing).
- SMB admin interface simplified: SMB File Sharing ON/OFF toggle + Enabled/Disabled/Needs-setup status pill; host setup, configuration and provisioning instructions moved into collapsed “Advanced settings”; per-user SMB password field with confirmation, never re-displayed.
- Full isolated suite EXIT=0 (frontend Vitest 31 files/236 tests; backend incl 85 SMB enable checks + real Samba sandbox round-trip; dist drift 13/13).

## Historical development notes (pre-1.0.0 engineering ledger)

- 2026-11-17: Share dialog source-tab layout repair. `.sc-source`
  grid now uses three equal columns `repeat(3, minmax(0,1fr))` (was `1fr 1fr`
  → third tab wrapped to row 2) so **dumpbox Files / This Device / Server
  Folders** sit on one row; tab buttons get `min-width:0`, `white-space:nowrap`,
  ellipsis overflow, balanced label padding, and a narrow-screen rule
  (`≤600px`: smaller font/padding). No skin overrides exist for `.sc-source`.
  Added regression tests: CSS layout contract + tab-switch preserves picks and
  queued device files (`tests/share-sources.test.jsx`, 6 → green).
- (2026-11-16): colour-picker interaction repair. Custom SVG-style
  popover picker (`frontend/src/ColorPicker.jsx`) replaces the native
  `<input type="color">` control on Linux/WebKitGTK (whose GTK chooser
  committed on swatch press and closed the popup). Swatches preview on
  press and commit only via **Select**; a >8px movement threshold treats a
  press as scroll/drag, so swatch lists still scroll smoothly. The
  gradient square and hue slider drag continuously using Pointer Events
  with `setPointerCapture`, bounds cached once per drag, and
  `requestAnimationFrame` batching; the thumb has no movement transition
  (no trailing). Cancel discards; Escape cancels, Enter commits. New
  tests: `tests/color-picker.test.jsx` (11) + `appearance-picker` rewrite
  (6) — 24/24 focused pass; full frontend suite green under
  `scripts/test-isolated.sh` (ambient-server files require that harness).
- (2026-11-16): production website login repair. Root causes:
  (1) frontend `Auth` stage initialized inverted (`useState(setup?"login":"setup")`)
  so existing installs showed the setup form and POSTed `/api/setup`; the
  sign-in form was unreachable. Frontend `Auth` rewritten (setup/login
  stages), with a `SessionError` retry state when the session probe fails.
  (2) `auth.js setupSession` passed `expiredInterval` top-level and the
  raw database handle to better-sqlite3-session-store, so its
  `clearExpiredSessions()` timer threw "The database connection is not open"
  once the DB closed; now guarded client + `expired:{clear:true,intervalMs:3600000}`.
  New auth-login.test.jsx (4 tests). Full isolated suite EXIT=0 (frontend 31
  files/216 tests; dist drift 13/13). Production frontend assets live
  immediately (served from dist); backend auth.js change requires a reviewed
  restart to take effect (approval pending).
- (2026-11-16): SMB setup repair & validation. `detect()` now runs
  `systemctl show smbd` (service state detail; manager-unavailable distinguished
  from probe errors) and reads host interfaces through the network seam; new
  `accountCheck()` reads /etc/passwd (seam `DUMPBOX_TEST_PASSWD_PATH`), and
  `buildPlan` gained a `host-accounts` required step (satisfied only when every
  configured SMB user has a matching Unix account — never guessed from the
  dumpbox login). Trusted-network gate added end-to-end: `smb-config.js`
  helpers (`addrToBytes`/`ipKind`/`cidrContains`/`classifyTrustedValue`/
  `resolveTrustedBinding`) fail closed on public or unmatched bindings and warn
  on loopback-only; `POST /api/admin/smb/enable` returns
  `409 NETWORK_NOT_TRUSTED` / `409 CONFIG_VALIDATION_FAILED`; validation now
  parses the real merged config via `testparm` without touching /etc;
  `pendingProvisionCommands` skips users without a Unix account (with an
  explanatory comment) and never emits credentials. SmbCard: “Host setup”
  block surfaces warnings/network hints, gates Enable on a trusted binding, and
  adds a Disable action in the active state. Tests: test-smb-enable.js 79
  checks, smb-card.test.jsx 8/8, kernel-integration SMB CLI shape; full isolated
  suite EXIT=0 (frontend 30 files/211 tests, dist drift 13/13).
- (2026-11-16): SMB one-click host enable. New `backend/core/smb-enable.js`
  (detect → plan → consent-gated script apply with backup/testparm/service verify →
  journal; revert/disable with confirm). Routes `GET/POST /api/admin/smb/enable-plan`,
  `POST /api/admin/smb/enable`, `POST /api/admin/smb/disable` (+ v1 aliases, audit,
  OpenAPI 125 groups/117 paths). SmbCard gained a “Host setup” section: readiness
  steps, auto-install Samba checkbox, approval-method select (pkexec recommended /
  sudo / direct), active state banner with disable. Test harness: `test-smb-enable.js`
  52 checks (fixture runner); backup-restore suites tolerate full root filesystems via
  `DUMPBOX_TEST_TMP_BASE` (512 MiB staging reserve moves to a mounted filesystem);
  real Samba sandbox validation added (`scripts/test-smb-real-sandbox.sh`: unprivileged
  `smbd` 4.19.5 on a loopback high port, real `smbclient` put/get/rename/delete with
  byte-identical hash asserts; wired into the isolated suite); full isolated suite
  EXIT=0 (frontend 30 files/210 tests, dist drift 13/13).
- (2026-11-16): colour-picker UI restored to original native
  `<input type="color">` + hex rows + custom-accent circle (HSV popover
  removed — no popup clipping/dismissal surface). Backend service-status:
  `systemd --user` now reachable when the backend runs outside a desktop
  session (XDG_RUNTIME_DIR/DBUS_SESSION_BUS_ADDRESS defaults), and runtime()
  reports truthful `unavailable` / `manager-unavailable` modes with
  actionable reasons (was generic "Service state unknown"). Tests:
  appearance-picker 6/6, admin-runtime 33/33, full isolated suite EXIT=0
  (frontend 30 files/207 tests, v1 coverage, D13 drill, dist drift 13/13).
- Earlier local package lifecycle checks were recorded during development.
  They do not verify the provenance or clean installation of the package
  prepared for this release.
- Added a user acceptance test guide, now maintained as
  `docs/MANUAL-ACCEPTANCE-PLAN.md`; the earlier handoff notes were not
  published with the source tree.
- Added a managed SQLite v0 baseline and checksummed migrations through v5.
- Added atomic quota reservations, a durable SQLite job queue, and persistent
  authenticated LocalDrop signalling.
- Added session lifecycle APIs, audit integration, and initial `/api/v1`
  discovery, file metadata, cursor pagination, upload compatibility, search,
  and self-profile routes.
- Added source-publication safeguards and portable configuration documentation.

### Known gaps

- The v1 API still uses legacy request/response shapes for most resources.
- SMB server configuration and WebDAV are implemented source-side; host-level
  provisioning (Samba install/service, kernel project quotas, real-device
  testing) remains gated on host approval.
- Full backup/restore failure drills, WebDAV interoperability, and storage
  provider/root migration remain incomplete.
- DumpBox is licensed under MIT. The GPL-3.0-only session store and the
  `error@4.4.0` attribution gap were removed; package provenance is recorded in
  `docs/reference/CLIENT-PROVENANCE.md`.

