# UI/UX review notes — DumpBox 1.0.0 (source-level, no VM)

These notes record a read-only source review of the frontend plus the nine
existing screenshots in `assets/screenshots/`. They complement, and do not
replace, the manual acceptance checks in `docs/MANUAL-ACCEPTANCE-PLAN.md`.

## Status

- All nine screenshots show the current dark desktop interface at ~1366x768.
  No personal paths, hostnames, Tailscale IDs, credentials or unredacted
  secrets are visible; share links and QR codes are deliberately hidden, and
  the Server Admin account name is redacted. README captions match what the
  images show. None looked stale relative to the source.
- No screenshot shows a viewport below ~1366px, so every mobile/tablet layout
  conclusion below is source-verified only and needs human confirmation.

## Implemented low-risk corrections

These are small, locally verifiable CSS/markup changes; they do not redesign
the UI, add dependencies or change backend behavior:

- File-browser "more" (`.dots`) touch targets raised from 26/30px to 40px in
  the mobile breakpoints (`frontend/src/style.css`).
- Appearance accent swatches (`.sw button`) raised to 40px under
  `@media(hover:none)` (`frontend/src/style.css`).
- Server Admin tab, segment, icon, button and menu-item targets get a 40px
  minimum height under `@media(pointer:coarse)`
  (`frontend/src/server-admin.css`).
- Icon-only buttons in the file viewer and file-browser toolbar now carry
  `aria-label` (and view-toggle buttons an `aria-pressed` state)
  (`frontend/src/main.jsx`).

## Needs manual acceptance testing (not verifiable from source)

- **Dialogs on short/phone viewports.** The settings modal uses a forced
  height with `overflow:hidden` and full-screen overrides at <=430px; confirm
  the footer buttons remain reachable with the longest forms (Add account,
  receiving-link creation). See manual plan R4.
- **Context-menu clamping on a short phone viewport.** `FMMenu` clamps to
  hardcoded offsets rather than measuring its own height; a tall menu may
  overflow the bottom. Confirm on a real phone. See manual plan R4/R6.
- **Keyboard navigation of menus.** Menus handle Escape but have no arrow-key
  roving focus; confirm with a keyboard and screen reader. See manual plan T6
  and R7.
- **Clipped accounts table in the Server Admin screenshot.** The last column
  reads "LAS"/"1 da..." because `.user-table{min-width:820px}` sits in a scroll
  container. Confirm whether the horizontal scroll is discoverable in the
  running app; if not, a small visible scroll affordance is a follow-up. See
  manual plan O1/R4.
- **Loading/error coverage per async view.** Skeletons, empty states and a
  "Try again" path exist, but whether every Shares, Drop Rooms, LocalDrop and
  Server Admin tab shows a spinner/error consistently needs a running server.
  See manual plan T1/T2.
- **Universal Drop "receiving is online" banner.** README states no public
  endpoint was enabled or tested for this source tree; confirm the disclaimer
  still matches the built application. See manual plan L8/L9.

## Maintenance note (no change made)

`frontend/src/modern.css`, `admin.css`, `admin-integrated.css`,
`skins/cargo.css` and `skins/explorer.css` are not imported by the app. They
look like legacy/duplicate styling surface. They were left untouched because
deleting files is outside this review's scope; classify as a minor cleanup
candidate for a future, separately reviewed change.
