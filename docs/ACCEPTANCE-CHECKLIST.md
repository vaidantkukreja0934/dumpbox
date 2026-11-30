# Acceptance checklist — DumpBox 1.0.0

This is the summary checklist for the published 1.0.0 acceptance record. The
release operator confirmed the manual/device items below on 2026-11-27; they
are recorded as completed and must not be repeated. Full test descriptions and
evidence categories are in [MANUAL-ACCEPTANCE-PLAN.md](MANUAL-ACCEPTANCE-PLAN.md).
Automated CI and isolated-harness results are summarised in
[TESTING.md](TESTING.md).

> **Do not run these checks against live DumpBox data.** Use a fresh test
> instance, a spare machine, or a disposable virtual machine with copies of
> files you can delete. The release process must not modify the live
> installation, database or uploaded files.

## Results summary

| Area | Status |
| --- | --- |
| Android / tablet browser use | Operator-confirmed — completed |
| Actual Local Drop file transfer | Operator-confirmed — completed |
| WebDAV device access | Operator-confirmed — completed |
| Backup and restoration | Operator-confirmed — completed |
| Universal Drop | Operator-confirmed — completed |
| Copy destinations D-1 / D-2, Trash/Restore D-3, one-time D-7 | Operator-confirmed — completed |
| 30-day expiry waiting test | Waived by operator; server-side expiry verification accepted |
| Frontend / backend regression, integration, packaging, install, security and dependency checks | Automated CI / isolated harness — passed |
| Source manifest, checksums and privacy gates | Automated CI / isolated harness — passed |
| Separate-device Tailscale, real SMB host/share, reverse proxy, locked-keyring signout, keyboard/screen-reader, iPad/iPhone specifics | Optional further validation; not part of the confirmed set |

Legend: **operator-confirmed** = completed and confirmed by the release
operator; **automated** = covered by CI or the isolated harness; **optional**
= outside the confirmed set and not a release blocker. The checklists below are
retained as the detailed catalogue behind this summary.

## 1. Installation and first run

- [ ] Fresh server install follows `docs/SERVER-INSTALL.md` without missing steps.
- [ ] `install.sh` or the documented manual steps complete without errors.
- [ ] The service starts and survives a reboot (systemd or the documented supervisor).
- [ ] The first-run setup page creates the owner account exactly once.
- [ ] The setup page cannot be reused after the owner exists.
- [ ] The owner can log in with the chosen password.
- [ ] A second account can be created by the owner.
- [ ] A non-owner account cannot reach Server Admin.

## 2. Login and sessions

- [ ] Login works in a private browser window.
- [ ] The session survives a page reload.
- [ ] The session survives closing and reopening the browser (within the configured lifetime).
- [ ] Logout ends the session; Back does not restore the file list.
- [ ] Changing a password invalidates other sessions as documented.
- [ ] A wrong password is rejected without revealing whether the account exists.
- [ ] Repeated wrong passwords are rate-limited.

## 3. Files and folders

- [ ] Upload a small file (under 1 MB).
- [ ] Upload a large file (at least 1 GB, or the configured limit if lower).
- [ ] Upload multiple files at once.
- [ ] Upload a file with spaces, accents and non-Latin characters in its name.
- [ ] Download a file and confirm its checksum matches the original.
- [ ] Create a folder.
- [ ] Create a nested folder.
- [ ] Copy a file into another folder.
- [ ] Copy a folder into another folder.
- [ ] Rename a file.
- [ ] Rename a folder.
- [ ] Move a file to another folder.
- [ ] Move a folder to another folder.
- [ ] Delete a file; confirm it appears in Trash.
- [ ] Restore the file from Trash; confirm its contents are intact.
- [ ] Permanently delete a file from Trash.
- [ ] Empty Trash and confirm the files are gone from storage.
- [ ] Confirm two users cannot see or modify each other's files.
- [ ] Confirm a filename containing `../` or an absolute path is rejected or
      stored harmlessly, not written outside the storage root.

## 4. Sharing and public links

- [ ] Share a file with another account; confirm the recipient can open it.
- [ ] Remove the share; confirm access stops.
- [ ] Create a public link for a file.
- [ ] Open the public link in a private window and download the file.
- [ ] Set a password on a public link; confirm the wrong password fails.
- [ ] Set an expiry on a public link; confirm an expired link is refused.
- [ ] Revoke a public link; confirm it stops working immediately.

## 5. Universal Drop and Drop Rooms

- [ ] Create a Drop Room and upload a file to it.
- [ ] Open the guest upload page in a private window.
- [ ] Upload a file as a guest.
- [ ] Confirm the owner sees the uploaded file.
- [ ] Confirm the guest cannot browse the owner's other files.
- [ ] Set an expiry on a Universal Drop link.
- [ ] Confirm an expired link is refused.
- [ ] Revoke a Universal Drop link and confirm it stops working.
- [ ] Confirm the upload page works on a phone browser.
- [ ] Confirm oversized uploads are rejected with a clear message.

## 6. SMB (if enabled)

- [ ] Follow `docs/SMB-INSTALLATION.md` on a test host.
- [ ] Mount the share from a second machine.
- [ ] Read a file over SMB.
- [ ] Write a new file over SMB.
- [ ] Rename and delete over SMB.
- [ ] Confirm the same file is visible in the DumpBox web interface.
- [ ] Confirm a user cannot mount another user's share.
- [ ] Unmount cleanly and confirm no stale locks remain.

## 7. WebDAV (if enabled)

- [ ] Connect with a WebDAV client using the documented URL and credentials.
- [ ] List a folder.
- [ ] Upload a file.
- [ ] Download a file.
- [ ] Rename and move a file.
- [ ] Delete a file.
- [ ] Confirm the change appears in the web interface.
- [ ] Confirm an incorrect password is refused.
- [ ] Confirm a lock created by one client is respected by another.

## 8. Mobile and browser access

- [ ] Open DumpBox on a phone in portrait orientation.
- [ ] Open it in landscape orientation.
- [ ] Log in.
- [ ] Upload a photo from the phone.
- [ ] Download a file to the phone.
- [ ] Open the public link page on a phone.
- [ ] Confirm the layout does not overflow or hide primary controls.
- [ ] Test on a second browser engine if available (for example Firefox and
      Chromium-based).

## 9. Desktop client

- [ ] Install the AppImage on a clean Linux user account.
- [ ] Launch it and connect to the test server.
- [ ] Log in and confirm the file list loads.
- [ ] Upload and download through the native client.
- [ ] Use a native save dialog to download a file.
- [ ] Close and reopen the client; confirm the session behaves as documented.
- [ ] Log out; confirm stored credentials are removed.
- [ ] Repeat the core checks with the `.deb` package.
- [ ] Uninstall the `.deb`; confirm user data is not silently deleted.
- [ ] Run the desktop integration and removal scripts; confirm the launcher
      and icon appear and disappear correctly.

## 10. Appearance and settings

- [ ] Change the theme in one client; confirm it appears in another after the
      documented sync interval.
- [ ] Change the accent or appearance setting; confirm it persists after reload.
- [ ] Open Settings and change a safe preference; confirm it persists.
- [ ] Open Server Admin and view users, storage and service status.
- [ ] Change a feature toggle (for example WebDAV); confirm the change takes
      effect and can be reverted.
- [ ] Confirm a non-admin account cannot open Server Admin.

## 11. Network and reconnection

- [ ] Access the server by LAN address.
- [ ] Access it through the documented remote-access method, if configured.
- [ ] Confirm the public URL setting rejects an `http://` or path-bearing URL.
- [ ] Disconnect the network during an upload; confirm a clear error and no
      corrupt file left behind.
- [ ] Reconnect; confirm the client recovers without a restart.
- [ ] Restart the server; confirm clients reconnect.
- [ ] Restart the client; confirm it reconnects.

## 12. Errors and limits

- [ ] Stop the server; confirm the client shows a useful error, not a blank page.
- [ ] Try to download a deleted file; confirm a clear 404-style message.
- [ ] Try to upload beyond the quota; confirm the upload is refused with the
      limit stated.
- [ ] Try an invalid login repeatedly; confirm throttling and a clear message.
- [ ] Confirm error pages do not reveal stack traces, filesystem paths or
      database details.
- [ ] Confirm logs do not contain passwords, session tokens or full file contents.

## 13. Backup, restore and upgrade

- [ ] Create a backup using `docs/BACKUP-RESTORE.md`.
- [ ] Verify the backup archive before restoring.
- [ ] Restore into a disposable instance.
- [ ] Confirm files, accounts, shares and settings survived.
- [ ] Confirm a failed or interrupted restore leaves the original data usable.
- [ ] Follow the upgrade guide from 1.0.0 to a test build and confirm rollback
      works.
- [ ] Confirm the uninstall guide removes the service without deleting data
      the user chose to keep.

## 14. Large-file and long-running operations

- [ ] Upload a file at or near the configured maximum.
- [ ] Download it and verify the checksum.
- [ ] Leave a large upload running while navigating elsewhere; confirm it
      either continues or fails cleanly.
- [ ] Confirm disk-full behaviour is reported honestly and does not corrupt
      existing files (use a small test filesystem, not the live disk).
- [ ] Confirm the trash cleanup job runs and respects the retention setting.

## Sign-off record

```
Release:               DumpBox 1.0.0, published 2026-11-30
Operator confirmation: manual/device items above confirmed 2026-11-27
Known failures:        none open in the confirmed set
Optional validation:   see summary table; not a release blocker
```

The operator-confirmed items are complete and are not to be repeated. Any
known failure is fixed or explicitly accepted in
`docs/KNOWN-LIMITATIONS.md`; unsupported platform claims are qualified in
`docs/PLATFORM-SUPPORT.md`.
