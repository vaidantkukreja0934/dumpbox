# Data ownership and encryption limits

## You own the data

dumpbox runs on your hardware. The files, database and backups belong to you,
and there is no dumpbox-operated cloud service that holds a copy. The project
contains no analytics or remote support access.

## What encryption is actually used

| Area | Protection |
| --- | --- |
| Passwords | bcrypt hashes (cost 12) in the database |
| Universal Drop links | AES-GCM sealing of link metadata |
| WebDAV lock tokens | random tokens |
| Backups | SHA-256 manifests to detect changes, **not** encryption |
| Transport (optional) | HTTPS/TLS that you configure |

## What is NOT encrypted

- The SQLite database (file names, sharing records, settings).
- The stored files themselves.
- Upload staging files and Trash contents.
- Backup archives.

They are plaintext on whatever filesystem you choose. If someone can read the
disk or the backup archive, they can read your data. dumpbox does not provide a
key, passphrase or recovery phrase, because it does not implement at-rest
encryption at all.

## What this means in practice

- Use full-disk encryption (for example LUKS) on the server machine if physical
  theft is a concern. That protects data at rest but not while the machine is
  running and unlocked.
- Keep backup archives in a private, encrypted location. Anyone holding a
  backup can read everything in it.
- Use HTTPS for all remote access so credentials and file contents are not sent
  in the clear over the network.
- Do not assume "self-hosted" means "encrypted". It means "under your control".

## Known limitations

At-rest encryption is a documented, accepted limitation of the current release
(1.1.1), not a hidden defect. Adding it would require key management and
migration design that does not exist yet. See
[Known limitations](KNOWN-LIMITATIONS.md).
