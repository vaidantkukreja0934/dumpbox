# Security Policy (DumpBox)

## Supported versions

| Version | Supported |
| --- | --- |
| 1.0.x | ✅ current source line |

## Reporting a vulnerability

- **Do not open a public issue** for security defects. The intended channel is
  GitHub private vulnerability reporting through **Security → Report a
  vulnerability**. That repository setting has not been verified as enabled,
  so this policy does not claim a verified private intake channel, and no
  alternate private contact address is published. The 1.0.0 release is public
  with this limitation disclosed. Owner-side action, if private reporting is
  wanted: open **Settings → Security → Report a vulnerability**, enable it,
  and confirm the reporting link appears. This is a configuration preference,
  not a release blocker.
- Include affected version(s), reproduction steps, and impact; state whether
  the issue is exploitable without an account.
- **Never include real credentials, cookies, tokens, `.env` contents, personal
  data, hostnames or IP addresses.** Use synthetic examples.
- When reporting, include the affected version(s), reproduction steps and
  impact. The maintainer aims to acknowledge reports within 7 days and provide
  a fix plan/timeline. Public disclosure happens after a fix is released and
  verified.

## Security model summary

- Sessions: regenerated at login, HttpOnly + SameSite=Lax, `Secure` when
  `DUMPBOX_COOKIE_SECURE=1` (use HTTPS), 30-day expiry, destroyed on logout /
  user-disable.
- Admin actions require a browser session (device credentials are refused).
- Mutations require same-origin; remote insecure HTTP is rejected; loopback
  HTTP is an explicit narrow development carve-out. First-run setup is
  restricted to a local browser.
- Passwords: bcrypt (cost 12), 8–1024 chars for every account path (first-run
  setup, registration, administrator and API changes); generic login errors;
  per-IP throttling. SMB host provisioning reads passwords from stdin only.
- Public registration is disabled by default and rate-limited. When an
  administrator explicitly enables it, the distinct `USERNAME_EXISTS` response
  permits username enumeration; this is a documented, low-priority limitation
  rather than a hidden behaviour. Enabling registration on a public endpoint is
  an administrator decision.
- File paths are validated against the user's owned subtree; symlinks and
  special files are skipped by reconciliation; uploads land in pending staging
  and are published with no-overwrite semantics.
- WebDAV uses device tokens; Basic credentials must only be used over HTTPS.
- The session secret is random, mode 0600 and stored outside container layers.
  Both Server Console backups and portable `backup.sh` archives exclude it by
  design; restore preserves the local secret or generates a fresh one.
  Both archive types are plaintext and must be stored privately — see
  [backup and restore](docs/BACKUP-RESTORE.md).
- **Encryption at rest is not implemented.** TLS protects transport only; files,
  the database and backups are plaintext on disk. See
  [data ownership and encryption limits](docs/DATA-OWNERSHIP-AND-ENCRYPTION.md).

## Scope

This policy covers the DumpBox application source. The host environment
(firewall, SSH, Samba, Docker deployment, VPN) is the operator's
responsibility; guidance is in the documentation under `docs/`.
