# Security Policy (DumpBox)

## Supported versions

| Version | Supported |
| --- | --- |
| 1.0.x | ✅ current source line |

## Reporting a vulnerability

- **Do not open a public issue** for security defects. Use this repository's
  GitHub private vulnerability reporting feature through **Security → Report a
  vulnerability**. The maintainers must enable and verify this feature in the
  repository settings before public release. No alternate private contact
  address is published.
- Include affected version(s), reproduction steps, and impact; state whether
  the issue is exploitable without an account.
- **Never include real credentials, cookies, tokens, `.env` contents, personal
  data, hostnames or IP addresses.** Use synthetic examples.
- You should receive an acknowledgement within 7 days and a fix plan/timeline.
  Public disclosure happens after a fix is released and verified.

## Security model summary

- Sessions: regenerated at login, HttpOnly + SameSite=Lax, `Secure` when
  `DUMPBOX_COOKIE_SECURE=1` (use HTTPS), 30-day expiry, destroyed on logout /
  user-disable.
- Admin actions require a browser session (device credentials are refused).
- Mutations require same-origin; remote insecure HTTP is rejected; loopback
  HTTP is an explicit narrow development carve-out. First-run setup is
  restricted to a local browser.
- Passwords: bcrypt (cost 12), minimum 8 chars; generic login errors; per-IP
  throttling. SMB host provisioning reads passwords from stdin only.
- File paths are validated against the user's owned subtree; symlinks and
  special files are skipped by reconciliation; uploads land in pending staging
  and are published with no-overwrite semantics.
- WebDAV uses device tokens; Basic credentials must only be used over HTTPS.
- The session secret is random, mode 0600 and stored outside container layers.
  Server Console backups exclude it by design; a `backup.sh` bundle archive
  includes the `.env` file (with the secret) so a restored bundle keeps working.
  Both archive types are plaintext and must be stored privately — see
  [backup and restore](docs/BACKUP-RESTORE.md).
- **Encryption at rest is not implemented.** TLS protects transport only; files,
  the database and backups are plaintext on disk. See
  [data ownership and encryption limits](docs/DATA-OWNERSHIP-AND-ENCRYPTION.md).

## Scope

This policy covers the DumpBox application source. The host environment
(firewall, SSH, Samba, Docker/Umbrel deployment, VPN) is the operator's
responsibility; guidance is in the documentation under `docs/`.
