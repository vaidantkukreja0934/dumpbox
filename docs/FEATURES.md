# What you can do with dumpbox

Everything below works through the browser at `/dumpbox/` and through the
desktop client, unless noted. The desktop client is a window onto the same
server, not a separate product with fewer features.

## Files and folders

- Upload files and whole folders, by button or drag-and-drop.
- Browse, search, sort and select items.
- Create folders, rename, move and copy items.
- Download single files or a selection as a ZIP archive.
- A Trash area: files and folders can be moved to Trash and restored; permanent deletion is a separate action.
- Independent per-user storage spaces, with quotas you can set in the admin console.

## Sharing

- Create share links for files or folders, with an optional password.
- Give links an expiry date; expired and revoked links stop working.
- Share notes with a password gate for guests.
- **Drop Rooms** let other people drop files into a room you create, without
  having a full account. You can join a room by code.
- **Universal Drop** provides account-free file receiving for guests, with
  expiry, rate limits and a quota.

## Notes

A built-in rich-text notes area. Notes can be saved, edited, and shared with
guests using a password-protected link.

## Remote access protocols

- **WebDAV** — mount dumpbox as a network drive from a file manager or operating
  system. Access uses a device token you create in the web interface, and Basic
  credentials should only be used over HTTPS.
- **SMB / Windows file sharing** — supported in the application source. Setting
  up Samba on the host is deliberately left to the operator: dumpbox generates
  the exact commands for you but never runs them or changes host services
  itself. See [SMB installation](SMB-INSTALLATION.md).

## Administration

- A web **Server Console** for setup guidance, quotas, storage, users,
  backups, restores and migrations.
- User accounts with bcrypt password hashing, session controls and per-IP
  login throttling.
- An optional administrator account with separate powers.

## Themes and devices

- Several built-in appearance themes (including Liquid Glass, Obsidian and
  Temporal) in light and dark variants.
- The browser interface works on desktop, tablet and phone widths.
- Android and tablet browser access has been reported by the maintainer, but it is not independently verified by CI and remains a manual acceptance item.

## Not included yet

dumpbox does **not** provide encryption at rest, an automatic update channel,
a mobile native app, or host Samba provisioning. See
[Known limitations](KNOWN-LIMITATIONS.md) for the full list and
[Data ownership & encryption limits](DATA-OWNERSHIP-AND-ENCRYPTION.md) for what
the current protection actually covers.
