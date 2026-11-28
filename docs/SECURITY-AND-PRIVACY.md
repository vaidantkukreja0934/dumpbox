# Security and privacy

## The short version

dumpbox keeps your files on storage you control. It does not send them to a
third-party cloud. But **you are responsible for how you expose it**: a
self-hosted service is only as secure as its host, network and passwords.

## What dumpbox does to protect you

- Passwords are stored as bcrypt hashes (cost 12), never in plain text.
- Sessions are regenerated at login, use HttpOnly and SameSite=Lax cookies,
  become `Secure` over HTTPS, expire after 30 days, and are destroyed on logout
  or when a user is disabled.
- Login attempts are throttled per IP; admin actions require a real browser
  session and are not available to device credentials.
- State-changing requests must come from the same origin; remote insecure HTTP
  is rejected. First-run setup is restricted to a local browser.
- File paths are confined to each user's own storage tree. Symlinks and special
  files are skipped by reconciliation. Uploads are staged and published without
  overwriting existing files.
- The generated session secret is random, written mode 0600, and lives outside
  container layers. There are two backup systems: a Server Console backup
  deliberately excludes the session secret, while a server-bundle `backup.sh`
  archive includes the `.env` file (with the secret) so a restored bundle keeps
  working. Both archives are plaintext and must be stored privately — see
  [Backup and restore](BACKUP-RESTORE.md).
- WebDAV uses device tokens, and its credentials should only travel over HTTPS.
  The Umbrel/proxy template whitelists only the narrow WebDAV path.

## What you must do

- Use a strong, unique owner password and strong user passwords.
- Keep the server bound to loopback; expose it only through HTTPS with a reverse
  proxy or a VPN such as Tailscale. Never publish raw HTTP to the internet.
- Set `DUMPBOX_COOKIE_SECURE=1` and configure trusted-proxy/canonical-origin
  settings when a TLS proxy is in front. See
  [Server distribution](SERVER-DISTRIBUTION.md).
- Keep the host OS updated, restrict who can log into the machine, and protect
  the private `.env` file and backup archives — they are sensitive.
- Back up regularly and store backups somewhere private.

## Privacy facts

- dumpbox contains no analytics, telemetry or phone-home feature.
- Web and native clients talk only to the server address you configure.
- No personal machine details appear in the public documentation or release
  packages; historical engineering evidence is kept private.
- Any remote access you configure (VPN, proxy, SMB) is your own infrastructure.

## Encryption limits — important

dumpbox does **not** encrypt data at rest. SQLite, stored files, staged uploads
and backup archives are plaintext on disk. Transport encryption (HTTPS/TLS) is
only available when you configure it and protects data in transit, not on disk.
See [Data ownership & encryption limits](DATA-OWNERSHIP-AND-ENCRYPTION.md).

## Reporting a security issue

Do not open a public issue. Follow [SECURITY.md](../SECURITY.md).
