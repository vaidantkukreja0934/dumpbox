# DumpBox 1.0.0 — acceptance record and test catalogue

Status: **completed acceptance record for the published 1.0.0 release.** The
release operator confirmed the manual/device testing listed below on
2026-11-27; this document records that work rather than presenting it as
outstanding. Items not individually confirmed are identified as automated
coverage or as optional further validation, not as evidence that the release
is untested.

This page serves two purposes: a record of the acceptance work completed for
1.0.0, and a detailed catalogue of the checks behind that work. The catalogue
retains the original test descriptions so the reasoning behind each check is
not lost. Do not repeat the operator-confirmed tests; they have already been
completed and are recorded below.

> **Do not run these checks against the live DumpBox installation, its
> database, `/mnt/nextcloud-data`, or any production files.** Use a spare host
> or a disposable VM with copies of files you can delete. Never stop, restart
> or reconfigure a running production VM for these tests.

## Evidence categories

- **Operator-confirmed (manual/device)** — completed and confirmed by the
  release operator on 2026-11-27. Not repeated by the publication work. No
  device models, screenshots or logs are inferred beyond that confirmation.
- **Automated CI / isolated harness** — covered by the release test suites and
  CI checks on the tagged source.
- **Waived by operator** — deliberately replaced by equivalent server-side
  verification.
- **Product limitation** — part of the documented 1.0.0 scope, not a missing
  test.
- **Optional further validation** — not a release blocker.

## Completed acceptance evidence

| Area | Evidence category | Result |
| --- | --- | --- |
| Android phone and tablet browser use | Operator-confirmed (manual/device) | Completed |
| Actual Local Drop file transfer between devices | Operator-confirmed (manual/device) | Completed |
| WebDAV device access and file operations | Operator-confirmed (manual/device) | Completed |
| Backup restoration | Operator-confirmed (manual/device) | Completed |
| Universal Drop receiving and acceptance flow | Operator-confirmed (manual/device) | Completed |
| Copy to a single chosen destination (D-1) | Operator-confirmed (manual/device) | Completed |
| Bulk copy to All files/root (D-2) | Operator-confirmed (manual/device) | Completed |
| Folder Trash and Restore in the UI (D-3) | Operator-confirmed (manual/device) | Completed |
| Universal Drop one-time semantics (D-7) | Operator-confirmed (manual/device) | Completed |
| 30-day expiry waiting test | Waived by operator | Server-side expiry verification accepted instead |
| Copy/download content checks F1–F4 | Automated CI / isolated harness | 27/27 isolated harness checks passed; path-resolution regression passes |
| Frontend and backend regression suites | Automated CI / isolated harness | 43/43 files, 319/319 tests; standalone sweep 33/33 |
| Desktop and server integration, packaging, install, security and dependency audits | Automated CI / isolated harness | Required CI, Security and release-workflow jobs passed on the tag |
| Source manifest, checksums and privacy gates | Automated CI / isolated harness | Manifest self-verifies; published checksums verified |
| Separate-device Tailscale, real SMB host/share, reverse proxy, locked-keyring signout, keyboard/screen-reader, iPad/iPhone specifics | Optional further validation | Not part of the operator-confirmed set; no claim made |

The operator-confirmed rows above are the release operator's confirmation and
must not be re-run or re-labelled as outstanding. The optional further
validation rows are genuinely outside the confirmed set and are documented as
such; they are not evidence that the confirmed testing did not happen.

Environment tags used below:

- **[local]** — disposable local test instance, browser on the same host.
- **[network]** — requires a LAN address, HTTPS reverse proxy, or VPN.
- **[VM]** — requires a disposable virtual machine.
- **[physical]** — requires a real phone/tablet or a second physical computer.
- **[device]** — requires physical USB/storage or Samba hardware behaviour.

---

## A. First-run setup and account creation

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| A1 | Fresh disposable server installed per `docs/SERVER-INSTALL.md`, no owner account, browser on the server host | Open the printed setup URL (`http://127.0.0.1:3070/dumpbox/`), create the owner account with a strong password | Setup completes once and lands in the Files workspace | Setup page is reachable from another machine, errors, or loops | Screenshot of completed setup (no password shown) | [local] |
| A2 | Owner exists | Re-open the setup URL / try to set up again | Setup is refused; no second owner can be created | Setup page can create another owner | URL + resulting page screenshot | [local] |
| A3 | Owner exists | Log out, log in as owner with the chosen password | Login succeeds | Correct password rejected | Screenshot of signed-in state | [local] |
| A4 | Owner logged in | In Server Admin → Accounts create a second account with a quota | Account appears with the right role and quota | Account missing, wrong role/quota | Screenshot of accounts list | [local] |
| A5 | Second account exists | Log in as the non-owner; try to open Server Admin | Access denied / Admin not visible | Non-owner reaches Server Admin | Screenshot of denied access | [local] |
| A6 | Fresh install | Confirm registration is off by default on the login/setup page | No self-registration path is offered | Public registration open by default | Screenshot | [local] |

## B. Login, logout and session persistence

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| B1 | Account exists | Log in from a private browser window | Login succeeds | Login fails in private mode | Screenshot | [local] |
| B2 | Logged in | Reload the page | Session survives | User is logged out on reload | Before/after screenshot | [local] |
| B3 | Logged in, "remember me"/persistent session used where offered | Close and reopen the browser within the configured lifetime | Session persists as documented | Session lost unexpectedly, or persists past documented lifetime | Timestamped screenshots | [local] |
| B4 | Logged in | Log out, then press Back | Back does not restore the file list | Authenticated content visible after logout | Screenshot after Back | [local] |
| B5 | Two sessions active | Change the account password in one session | Other session invalidated as documented | Other session stays authenticated | Session list screenshot | [local] |
| B6 | Login page open | Enter a wrong password repeatedly | Rejected without revealing whether the account exists; rate-limited | Account enumeration or no throttling | Error text + timing note | [local] |
| B7 | Logged in on desktop client while offline | Sign out with no connection, per `docs/KNOWN-LIMITATIONS.md` | Local saved credential cleared; server session may remain until expiry, as documented | Credential retained locally | Client state notes | [local] |

## C. File upload and download

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| C1 | Logged in, empty test folder | Upload a small file (<1 MB) | Upload completes; file listed | Upload hangs or fails | Screenshot + file listing | [local] |
| C2 | Logged in | Upload a large file (≥1 GB or configured cap) | Upload completes with progress | Fails, corrupts, or no progress | Screenshot + checksum | [local] |
| C3 | Logged in | Upload several files at once | All appear | Some silently missing | Listing screenshot | [local] |
| C4 | Logged in | Upload filenames with spaces, accents and non-Latin characters | Names preserved exactly | Names mangled or rejected | Filename listing | [local] |
| C5 | File uploaded | Download it and compute `sha256sum` locally | Checksum matches original | Checksum differs | Checksum output | [local] |
| C6 | Logged in | Attempt a filename with `../` or an absolute path | Rejected or stored harmlessly inside storage root | File written outside storage root | Path check + listing | [local] |
| C7 | Upload in progress | Cancel an upload (button and, separately, network drop) | Clear error; no partial/corrupt file left (server cleanup proven in tests) | Orphan partial file or blank page | Screenshot + storage listing | [local] |
| C8 | Quota nearly full | Upload beyond the account quota | Refused with the limit stated | Quota exceeded silently | Error screenshot | [local] |

## D. Folder creation and navigation

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| D1 | Logged in | Create a folder | Folder appears | Not created | Screenshot | [local] |
| D2 | Folder exists | Create a nested folder inside it | Nested folder appears at correct level | Wrong parent | Breadcrumb screenshot | [local] |
| D3 | Nested folders exist | Navigate down via folder click and back via breadcrumb/up | Correct path at every step | Lost or wrong path | Path trail screenshots | [local] |
| D4 | Files of mixed types exist | Use Photos/Videos/Audio/Documents shortcuts; switch grid/list; sort by size/date; search by name | Correct filtered/sorted results | Wrong or empty results | Filter screenshots | [local] |
| D5 | Empty account/folder | Open an empty folder | Clear empty state, not a blank area | Blank or broken view | Screenshot | [local] |

## E. Rename and move

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| E1 | File and folder exist | Rename each via context menu | New names shown in place | Rename not reflected | Screenshot | [local] |
| E2 | Two folders exist | Move a file into the other folder | File appears in destination, gone from source | Wrong location or duplicate | Before/after screenshots | [local] |
| E3 | Nested folders exist | Move a folder (with contents) into another folder | Whole subtree relocated; navigation inside works | Contents lost or path broken | Breadcrumb + listing | [local] |
| E4 | File moved | Open/download the moved file | Opens/downloads correctly | 404 "File data not found" | File open screenshot | [local] |
| E5 | Two users | Try to rename/move another user's file | Denied | Cross-user modification succeeds | Error screenshot | [local] |

## F. Copy and download after copy — **completed**

> This section covers the move/copy content-download regression. The source fix
> is integrated in this tree (owned rows always resolve with their logical
> folder; see `scripts/test-file-path-resolution.js`) and was verified by the
> isolated running-app harness (27/27 checks) and by the path-resolution
> regression. Operator confirmation covers D-1/D-2/D-3/D-7; F1–F4 are recorded
> as automated/isolated coverage, not as operator-confirmed manual tests.

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| **F1** | Source file with known checksum in folder A; empty folder B | Copy the file from A into B | Copy appears in B and original remains in A | Copy missing or original changed | Before/after listing | [local] |
| **F2** | File copied in F1 | **Download the copied file** from B and compute `sha256sum` | Downloaded bytes match the original checksum exactly | 404 "File data not found", empty/wrong content, or checksum mismatch | Both checksums side by side | [local] |
| **F3** | Source **folder** with nested files, known checksums; empty destination folder | Copy the folder into the chosen destination; download the copied folder as ZIP; verify an inner file's checksum | Copy lands in the **chosen** destination (not beside the original); ZIP has correct files and content | Copy placed beside original; ZIP 404/wrong/empty content | Destination listing + ZIP contents + checksums | [local] |
| **F4** | File moved in E2/E3 | Download the moved file and a share/bundle containing it | Moved content downloads correctly via both paths | 404 or stale path in share/bundle | Checksums + share download | [local] |

## G. Nested folder operations

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| G1 | Deep tree (≥3 levels) with files | Create, rename, move and copy within deep levels | All operations keep logical and physical layout consistent | Ops fail at depth or paths desync | Tree screenshots | [local] |
| G2 | Deep tree | Download a nested folder as ZIP | ZIP preserves relative structure and contents | Flattened or missing files | ZIP listing screenshot | [local] |
| G3 | Deep tree | Delete a nested file, then restore from Trash | File returns to its original folder with intact content | Restored to wrong place or content lost | Before/after listing | [local] |
| G4 | WebDAV/SMB enabled | Repeat a nested create/rename/move from a network client and check the web view | Both views agree | Logical/physical desync | Web + client screenshots | [network] |

## H. Trash, restore and permanent deletion

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| H1 | File exists | Delete it; open Trash | File in Trash, not in original folder | Immediate permanent delete | Screenshot | [local] |
| H2 | File in Trash | Restore it; open original folder | File back in original folder, content intact | Wrong location or corrupt | Screenshot + checksum | [local] |
| H3 | File in Trash | Permanently delete it; check storage dir | Gone from Trash and storage | Residual file | Listing | [local] |
| H4 | Several trashed files | Empty Trash | All gone; disk space reclaimed as documented | Files remain | Storage meter screenshot | [local] |
| H5 | Trash retention configured | Wait/trigger retention cleanup per `docs/STORAGE.md` | Cleanup respects retention setting | Files removed too early/late | Config + result notes | [local] |

## I. Shared links, password protection and download limits

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| I1 | File exists | Share with another account; recipient opens it | Recipient can open and download | Access denied or wrong file | Recipient screenshot | [local] |
| I2 | Share exists | Remove the share; retry access | Access stops | Still accessible | Error screenshot | [local] |
| I3 | File/folder exists | Create a public link; open in private window; download | Download works; correct bytes/file type (bundle share saves `.zip`) | Wrong content or extension | Downloaded file + checksum | [local] |
| I4 | Public link | Set a password; try wrong then correct password | Wrong rejected, correct accepted | Password bypass | Screenshots | [local] |
| I5 | Public link | Set a download limit; download that many times, then once more | Limit enforced with a clear message | Unlimited downloads | Count + error screenshot | [local] |
| I6 | Public link | Set one-time use; open twice | Second attempt refused | Reusable | Screenshots | [local] |
| I7 | Public link | Check QR code opens the link on a phone | QR resolves to the same link | QR wrong/unreadable | Phone screenshot | [physical] |
| I8 | Share details page | Check access details/expiry display | Details match settings | Stale/wrong info | Screenshot | [local] |

## J. Link revocation and expiry

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| J1 | Active public link | Revoke it; retry in private window | Stops working immediately | Still works | Error screenshot | [local] |
| J2 | Link with near-term expiry | Wait for expiry; retry | Expired link refused | Still works | Timestamped error screenshot | [local] |
| J3 | Shared folder link | Revoke; confirm all contained files become inaccessible | Full revocation | Some files still reachable | Access screenshots | [local] |

## K. Drop Rooms creation, upload and download

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| K1 | Logged in | Create a room with each duration option (1 h, 6 h, 24 h, 7 d) | Room created with chosen lifetime | Wrong duration | Screenshots | [local] |
| K2 | Room exists | Open guest page in a private window; upload a file as guest | Owner sees the file | Guest upload missing | Guest + owner screenshots | [local] |
| K3 | Guest page open | Try to browse owner's other files | Guest cannot see anything outside the room | Library exposed | Screenshot | [local] |
| K4 | Room file exists | Owner downloads the guest file; verify checksum | Correct content | Wrong/missing content | Checksum | [local] |
| K5 | Room exists | Let room expire; retry guest page | Room and files removed; page refused | Room still accessible | Error screenshot | [local] |
| K6 | Guest page on a phone | Upload a photo from a phone browser | Upload works on mobile | Mobile upload broken | Phone screenshot | [physical] |
| K7 | Room exists | Attempt an oversized upload | Rejected with a clear message | Silent failure | Error screenshot | [local] |

## L. Universal Drop lifecycle and expiry

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| L1 | Logged in; Universal Drop off by default | Confirm it is off; enable it deliberately | Stays off until explicitly enabled | Enabled by default | Settings screenshot | [local] |
| L2 | Enabled | Create a receiving link with expiry and size limits | Link created with stated limits | Limits ignored | Screenshot | [local] |
| L3 | Receiving link open in private window as sender | Send files without an account | Files land in quarantine, owner sees them pending; sender never sees the library | Sender sees library, or files land directly | Sender/owner screenshots | [local] |
| L4 | Pending files | Accept into library; verify file content | Accepted file appears in library with correct bytes | Missing/corrupt | Checksum + listing | [local] |
| L5 | Pending files | Reject/delete a pending file | Not imported; quarantine cleared | File imported anyway | Listing | [local] |
| L6 | Receiving link | Let link expire; retry | Refused | Still works | Error screenshot | [local] |
| L7 | Receiving link | Revoke link; retry | Refused immediately | Still works | Error screenshot | [local] |
| L8 | Universal Drop status | Confirm README/`docs/UNIVERSAL-DROP.md` claim: no public endpoint tested in this source tree | Docs do not claim a tested public tunnel | Docs overclaim | Doc cross-check | [local] |
| L9 | Public receiving enabled by operator with own HTTPS | Send from an external browser | Works behind operator's HTTPS | Public flow broken/unverified claim | Screenshots | [network] |

## M. WebDAV authentication and file operations

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| M1 | WebDAV enabled; device token created in web UI | Connect a WebDAV client to `/dumpbox/webdav/` with token credentials | Connection succeeds | Auth fails | Client connection screenshot | [network] |
| M2 | Connected | List a folder | Correct listing | Wrong/empty listing | Client screenshot | [network] |
| M3 | Connected | Upload, then download a file; verify checksum | Correct bytes both ways | Corrupt/missing | Checksums | [network] |
| M4 | Connected | Rename and move a file via client; check web view | Changes reflected in web UI | Desync | Two screenshots | [network] |
| M5 | Connected | Delete a file; check Trash/web | Deletion reflected | Orphan/stale file | Screenshots | [network] |
| M6 | Connected | Try a wrong password/token | Refused | Auth bypass | Error text | [network] |
| M7 | Two WebDAV clients | Create a lock in one; check the other respects it | Lock honoured | Lock ignored | Client logs | [network] |
| M8 | WebDAV device password secret panel | Create a password and dismiss/revoke the secret panel (regression from release notes) | ID returned; secret panel dismisses after revoking | Panel stuck | Screenshot | [local] |

## N. SMB read/write interoperability

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| N1 | Host-side setup done per `docs/SMB-INSTALLATION.md` on a test host | Mount the share from a **second physical machine** | Mount succeeds | Mount fails | Mount command + output | [physical] |
| N2 | Mounted | Read a file created in the web UI | Correct content | Wrong/missing | File check | [physical] |
| N3 | Mounted | Write a new file over SMB; open it in the web UI | File visible with correct content | Invisible/corrupt | Two screenshots | [physical] |
| N4 | Mounted | Rename and delete over SMB; check web | Changes reflected | Desync | Screenshots | [physical] |
| N5 | Two accounts | Try to mount another user's share | Denied | Cross-user access | Error output | [physical] |
| N6 | Mounted | Unmount cleanly; check for stale locks | Clean unmount, no stale locks | Locks persist | `mount`/lock output | [physical] |
| N7 | SMB enabled | Confirm docs do not claim DumpBox configures Samba automatically | Docs state host-side setup required | Doc overclaim | Doc cross-check | [local] |

## O. Server administration and network settings

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| O1 | Admin logged in | Open Server Admin; view users, storage, services, activity | All sections load with correct data | Blank/error sections | Screenshots | [local] |
| O2 | Admin | Create/enable/disable an account; set a quota | Changes apply | Not applied | Accounts screenshot | [local] |
| O3 | Admin | Toggle a service (e.g. WebDAV) on and back off | Toggle takes effect and reverts | Stuck state | Before/after screenshots | [local] |
| O4 | Admin | Set a public URL; try `http://` and a URL with a path | Invalid URL rejected | Invalid URL accepted | Error screenshots | [local] |
| O5 | Admin | Session inventory UI is not shipped; verify via API `GET /api/v1/admin/users/:id/sessions` and `DELETE /api/v1/sessions/:id` if used by a future UI | API supports list/revocation; UI absence is documented in KNOWN-LIMITATIONS | API route missing or wrong | API response log | [local] |
| O6 | Admin | Trigger a maintenance action (e.g. reconciler status) | Reports honest status | Hidden/incorrect status | Screenshot | [local] |

## P. Backup and restore

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| P1 | Test instance with real test files | Create a backup per `docs/BACKUP-RESTORE.md` | Archive created at chosen path | Backup fails | Archive listing | [local] |
| P2 | Backup exists | Verify the archive before restoring | Verification reports OK | Verification fails silently | Verify output | [local] |
| P3 | Disposable second instance | Restore the backup there | Restore completes | Restore fails | Log output | [local] |
| P4 | Restored instance | Confirm files, accounts, shares and settings survived | All present | Data missing | Listing screenshots | [local] |
| P5 | Backup exists | Interrupt a restore mid-way; check original instance | Original data still usable | Original destroyed | State notes | [local] |
| P6 | Offline backup/restore scripts | Run `scripts/test-shell-backup-restore.sh` on the test host | Passes | Fails | Command output | [local] |

## Q. Desktop client behavior

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| Q1 | Published AppImage from the v1.0.0 release; clean Linux host available | Install/launch on a **clean Linux user account / clean host** | Launches and connects to test server | Won't launch; missing libs unhandled | Screenshots + version | [physical] |
| Q2 | Client launched | Log in; file list loads | Correct list | Blank/error | Screenshot | [physical] |
| Q3 | Client connected | Upload and download through the native client | Correct bytes | Transfer fails | Checksum | [physical] |
| Q4 | Client connected | Download using a native save dialog | File saved to chosen path | Dialog broken | Screenshot | [physical] |
| Q5 | Client connected | Close and reopen; check session behavior as documented | Behaves as documented | Session lost/over-persisted | Screenshots | [physical] |
| Q6 | Client connected | Log out; check stored credentials removed | Credentials cleared | Credentials retained | Client state notes | [physical] |
| Q7 | `.deb` available locally | Repeat Q2–Q6 with the `.deb` package | Equivalent behavior | Package-specific failure | Screenshots | [physical] |
| Q8 | `.deb` installed | Uninstall; confirm user data not silently deleted | Data retained | Data deleted | Filesystem check | [physical] |
| Q9 | Desktop integration helpers | Run `deploy/desktop/integrate-desktop.sh` then `unintegrate-desktop.sh` | Launcher/icon appear then disappear | Leftovers | Screenshots | [physical] |
| Q10 | AppImage/icon | Confirm official icon (white cube on black) across app, launcher and packages | Consistent icon | Wrong icon | Screenshots | [physical] |

## R. Mobile and tablet responsiveness

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| R1 | Test server reachable | Open DumpBox on a **real phone** in portrait | No horizontal overflow; primary controls visible | Overflow/hidden controls | Screenshot | [physical] |
| R2 | Phone | Rotate to landscape | Layout adapts | Broken layout | Screenshot | [physical] |
| R3 | Phone | Log in, upload a photo, download a file | All work | Any fails | Screenshots | [physical] |
| R4 | Phone/tablet | Open a share link, dialog, context menu, Server Admin | Dialogs not clipped; menus reachable | Clipped/unreachable UI | Screenshots | [physical] |
| R5 | Real tablet | Repeat key file-browser and settings flows at tablet width | Layout correct | Broken layout | Screenshots | [physical] |
| R6 | Phone | Check touch targets (icons, buttons) are comfortably tappable | No tiny/mis-tappable controls | Too small | Notes + screenshots | [physical] |
| R7 | Firefox + Chromium-based browser | Repeat a core flow in both engines | Consistent behavior | Engine-specific break | Screenshots | [physical] |

## S. Restart and persistence

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| S1 | Disposable test server running | Restart the container/service; reload client | Service returns healthy; data intact | Service fails to start or data lost | Health screenshot | [local] |
| S2 | Test host | Reboot the host; check service auto-start per `docs/SYSTEMD-DEPLOYMENT.md` | Service comes back | No auto-start | `systemctl status` | [VM] |
| S3 | Client connected | Restart the server; confirm client reconnects | Reconnects without data loss | Stuck/disconnected | Screenshots | [local] |
| S4 | Client running | Restart the client; confirm reconnects | Reconnects | Stuck | Screenshots | [local] |
| S5 | Files/shares/accounts present | After restarts, verify checksums, shares and accounts persisted | Everything intact | Partial loss | Checksums + listings | [local] |

## T. Error handling and recovery

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| T1 | Client connected | Stop the test server; load a page | Useful error, not a blank page | Blank page | Screenshot | [local] |
| T2 | Logged in | Download a deleted file / invalid link | Clear 404-style message | Stack trace or blank | Screenshot | [local] |
| T3 | Client connected | Disconnect network mid-upload | Clear error, no corrupt file | Corrupt/orphan file | Screenshot + storage listing | [network] |
| T4 | Client connected | Reconnect; retry the operation | Recovers without restart | Stuck | Screenshots | [network] |
| T5 | Login page | Repeated invalid login | Throttled with clear message | No throttle/leaks info | Error text | [local] |
| T6 | Error pages/logs | Inspect for stack traces, filesystem paths, DB details, passwords, session tokens, file contents | None exposed | Any leaked | Redacted screenshot | [local] |
| T7 | Near-full small test filesystem | Fill disk; attempt an upload | Honest disk-full error; existing files uncorrupted | Silent corruption | Error + checksums | [device] |

## U. Notes, Local Drop, themes and UI states

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| U1 | Logged in | Create a note, edit it, reload, and verify the content and timestamp | Note persists and renders correctly | Lost edit or broken formatting | Screenshots | [local] |
| U2 | Note with images | Insert an image, export the note and reopen the export | Images survive export | Broken/missing images | Exported file + screenshot | [local] |
| U3 | Two accounts | Share a note read-only with the second account; attempt an edit as the recipient | Recipient can read but not edit | Missing/incorrect access control | Screenshots | [local] |
| U4 | Logged in | Create and join a Local Drop room between two browsers on the same host | Peers connect and transfer file bytes directly | No connection or transfer stalls | Screenshots + checksums | [network] |
| U5 | Local Drop connected | Confirm in developer tools that the shipped client uses the configured public STUN server and that no file bytes traverse it | Privacy statement matches observed behaviour | Bytes seen at STUN or undocumented endpoint | Network capture (redacted) | [network] |
| U6 | Logged in | Switch light, dark and system themes; reload | Selection persists and all views remain readable | Theme lost or unreadable | Screenshots | [local] |
| U7 | Logged in | Change the accent colour and reload | Accent persists across views | Accent lost/inconsistent | Screenshots | [local] |
| U8 | Slow/limited test server | Open every main view and observe first load, empty list, success and error states | Each view shows a spinner, an empty state or content, and a retry path on error | Blank/stuck view or missing empty state | Screenshots | [local] |
| U9 | Empty account | Open Files, Shares, Drop Rooms, Universal Drop, Notes and Server Admin tabs with no data | Clear empty states with working primary actions | Blank panels | Screenshots | [local] |
| U10 | Screen reader available | Navigate the top bar, file list, context menu and a dialog with the keyboard only | Focus is visible, Escape closes overlays, and controls have accessible names | Hidden/unreachable or unnamed controls | Notes + screenshots | [physical] |
| U11 | Keyboard only | Tab through the tree/navigation and activate link and switch controls | All controls reachable and operable | Trapped focus or unlabelled toggle | Notes | [physical] |
| U12 | Phone viewport | Repeat U1–U7 at phone width | No clipping; touch targets usable | Clipped/unreachable controls | Screenshots | [physical] |

## V. Folder Trash/Restore, copy destinations and downloads

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| V1 | Folder with files and a nested folder | Trash the parent folder from the file browser | Folder and descendants move to Trash; nothing is permanently deleted | Missing descendants or permanent delete | Listings + screenshots | [local] |
| V2 | Trashed folder from V1 | Restore it and verify all files and nested folders reappear with content intact | Full subtree restored with correct checksums | Missing/reordered content | Checksums + screenshots | [local] |
| V3 | Two accounts with same-named folders | Trash and restore each user's folder | Each user sees only their own subtree restored | Cross-user leakage/mixing | Listings | [local] |
| V4 | File and a folder selected | Use Copy → destination picker; choose a specific nested folder | Copy lands in the chosen folder; originals remain | Copy to wrong folder or missing files | Listings + checksums | [local] |
| V5 | File selected | Use Copy and explicitly choose All files/root | Copy lands at root, distinct from omitting a destination | Root selection confused with omission | Listings | [local] |
| V6 | Copied files from V4/V5 | Download each copy and compare SHA-256 to the source | Content matches byte-for-byte | Corrupt/wrong content | Checksums | [local] |
| V7 | Files and folders selected | Download a ZIP and open it | Archive contains the intended items with correct names | Missing/extra/corrupt entries | Archive listing | [local] |
| V8 | Active share/bundle | Download via a single-file link, a folder link and a bundle link | All three download paths work and honour expiry/password | Any path broken | Screenshots | [local] |
| V9 | Universal Drop with quarantined files | Accept files and download them from the main library | Accepted files are stored and downloadable | Missing/quarantine leak | Checksums | [local] |

## W. Reverse proxy and locked-keyring signout

| # | Precondition | Exact user action | Expected result | Failure if… | Evidence | Env |
|---|---|---|---|---|---|---|
| W1 | Reverse proxy with HTTPS and `DUMPBOX_TRUST_PROXY` configured | Log in and use the app through the proxy | Cookies are Secure; origin checks accept the public origin | Login loop or CSRF/origin rejection | Screenshots + headers | [network] |
| W2 | Untrusted proxy setup | Send a request with a forged forwarded peer header during first-run setup | Setup remains gated to the local owner | Remote client can impersonate local setup | Request/response log | [network] |
| W3 | Native client with OS keyring locked | Sign out while the keyring cannot be unlocked | UI explains the retry limitation and does not leave a phantom session | Silent failure or misleading success | Screenshots | [physical] |
| W4 | Native client after W3 | Unlock keyring and sign out again | Session is revoked and credential removed | Stale credential/session | Screenshots | [physical] |
| W5 | Signed-out browser | Press browser Back after sign-out and inspect the rendered view | No authenticated UI is restored without a fresh session check | Signed-out UI visible | Screenshots | [local] |

---

## Exit criteria and current status

- The move/copy content-download regression (F1–F4) is cleared in the integrated
  build by automated and isolated checks; the operator-confirmed D-1/D-2/D-3/D-7
  cases are recorded as completed above.
- No known failure remains unfixed or explicitly accepted in
  `docs/KNOWN-LIMITATIONS.md`.
- Platform/device claims in README and docs are backed by the operator-confirmed
  testing recorded above or by automated checks; unsupported formats and
  unconfirmed environments are described as limitations or optional validation.
- Items in the catalogue that were not individually confirmed are not marked as
  operator-performed. They are either automated coverage, product limitations
  or optional further validation.
- The release artifacts are published and their checksums verified; the
  [physical]/[VM]/[network] items that need a new environment are listed as
  optional further validation, not as unfinished release work.

Do not re-run the operator-confirmed tests. Do not mark an item as
operator-confirmed merely because a related automated test exists.
