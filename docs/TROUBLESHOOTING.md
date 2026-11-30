# Troubleshooting

Start with the diagnostic script on the server machine (from the server bundle
folder):

```sh
./doctor.sh
```

It reports container status, health and logs without printing secrets.

## "Docker: permission denied"

Your user is not in the `docker` group. Add it, then log out and back in:

```sh
sudo usermod -aG docker "$USER"
```

Check with `docker info`. If you cannot use Docker at all, see the manual
source install reference in [Installation](INSTALLATION.md) (advanced).

## Image build stalls or fails at `npm ci`

The bundled installer builds with host networking by default, gives each
`npm ci` a five-minute timeout and up to three attempts for transient network
errors, and prints the npm log when it stops. If a build still fails:

- Re-run `./install.sh`. A failed build keeps `.env` and your data directories
  but starts no container, so the retry resumes with the original secret.
- Check the registry check the installer prints, and confirm this host can
  reach `https://registry.npmjs.org/` (including any proxy settings).
- If host networking is not allowed for builds on your host, set
  `DUMPBOX_BUILD_NETWORK=bridge` in `.env` and re-run `./install.sh`. Bridge
  builds are the ones most likely to stall on fresh hosts.
- The retry, timeout and resume logic is covered by offline tests with
  stubbed commands; only a real build on the target host verifies DNS, proxy
  and registry behaviour.

## "Port already in use"

Another service is using the port. Check which port the installer printed, then
see what is listening:

```sh
ss -ltnp | grep 3070
```

Either stop the conflicting service or set a different `DUMPBOX_HTTP_PORT` in
the bundle's `.env` and run `./status.sh restart`.

## The first-run setup screen refuses to work

Setup is restricted to a local browser on the server (`127.0.0.1`) unless a
special override is deliberately enabled. Open the URL on the server machine
itself, or use an SSH tunnel as described in
[Browser and mobile access](BROWSER-AND-MOBILE.md). Do not enable remote setup
to work around this.

## I cannot find the URL

The installer prints it at the end. The default is
`http://127.0.0.1:3070/dumpbox/`. To see the port again:

```sh
grep -E 'HOST|PORT' .env
./status.sh status
```

## The client cannot connect

- Confirm the server is running: `./status.sh status`.
- On the same machine use `http://127.0.0.1:3070/dumpbox/`. From another device use your
  HTTPS address — see [Remote access](REMOTE-ACCESS.md). There is no supported
  plain-HTTP LAN address; do not use a `192.168.x.x` URL.
- Remote **insecure HTTP** is rejected. Use HTTPS or a VPN.
- Behind a reverse proxy, make sure trusted-proxy and canonical-origin settings
  are configured; see [Remote access](REMOTE-ACCESS.md).

## Disk is full

Check with `df -h`. dumpbox refuses to start if its storage is unwritable.
Free space, then run `./status.sh restart`. Avoid creating backups on a disk
that is nearly full; move old archives elsewhere.

## Uploads fail or are slow

- Check free disk space with `df -h`.
- Check the user's quota in Server Console → Accounts.
- Large or interrupted uploads leave staged files that dumpbox cleans up
  automatically. If failures persist, run `./doctor.sh` and check logs.

## WebDAV will not mount

- Create a **device token** in the web interface and use it, not your login
  password, for WebDAV.
- Use HTTPS. WebDAV Basic credentials over plain HTTP are rejected and unsafe.
- When a TLS reverse proxy is used, expose only the paths you need (for example
  `/dumpbox/webdav/*` for WebDAV); other paths still require normal
  authentication.

## A backup or restore failed

- Verify the archive with its checksum file.
- Restore refuses non-empty targets unless `--replace` is given; `--replace`
  moves old data aside with a timestamp instead of deleting it.
- The CLI `.tar.gz` and Console `.zip` backups are **not interchangeable**.
  See [Backup and restore](BACKUP-RESTORE.md).

## I forgot a password

An administrator can reset a user password in Server Console → Accounts. There
is no self-service "forgot password" (no email service). If the owner password
is lost and there is no other admin, restore from a backup — see
[Backup and restore](BACKUP-RESTORE.md).

## After an update something broke

`upgrade.sh` backs up and rolls back automatically on failed health checks.
Check `./doctor.sh`, then restore the last good backup as described in
[Updates and rollback](UPDATES-AND-ROLLBACK.md).

## Still stuck

Read [Known limitations](KNOWN-LIMITATIONS.md) for what dumpbox does not yet
support. When asking for help, include the output of `./doctor.sh` (it contains
no secrets) but **never** paste your `.env`, tokens, cookies or passwords. For
security defects, follow [SECURITY.md](../SECURITY.md) instead of a public
issue.
