# dumpbox SMB — clean installation

SMB is an optional, host-level integration. dumpbox itself runs as a normal
user service; a small **root-owned helper** installs Samba packages and writes
Samba configuration. The application never writes files as root and never
handles the administrator password.

## One-command setup

After installing dumpbox (and creating at least one dumpbox account in the web
UI, or during install with `DUMPBOX_INSTALL_SMB=1 bash install.sh`), run on the
host as an administrator:

```bash
sudo bash ~/dumpbox/scripts/setup-smb.sh          # Debian/Ubuntu/Fedora/openSUSE/Arch/Alpine
```

No distribution name, username, home directory, interface name or IP address
is assumed by the script. It:

1. installs/upgrades the root-owned helper (`scripts/install-smb-helper.sh`);
2. detects the package manager from `/etc/os-release` and installs only the
   allowlisted Samba packages (apt/dnf/zypper/pacman/apk). It skips this step
   entirely if `smbd` and `testparm` already exist;
3. generates the Samba fragment from the dumpbox accounts (`--from-db` on a
   fresh install, before SMB users are configured in the UI) and deploys it
   through the existing dry-run/backup/apply/verify pipeline;
4. applies the optional Tailscale redirect **only if Tailscale is connected**,
   and installs a portable `network-online.target` boot unit for it;
5. validates the merged config with `testparm`, checks `smbd` is active and a
   445/139 listener exists.

Re-running the command is safe: the helper upgrade keeps a `.bak`, package
install is skipped when present, the include is idempotent and the redirect
uses `iptables -C` before adding rules.

Then set each account's SMB password in **Admin → SMB** in the web UI. Without
that step authentication fails by design; dumpbox never stores or generates
passwords for SMB.

Other modes:

```bash
sudo bash ~/dumpbox/scripts/setup-smb.sh verify   # report readiness, change nothing
sudo bash ~/dumpbox/scripts/setup-smb.sh disable  # remove redirect, restore pre-dumpbox Samba config
```

`disable` restores the exact pre-deploy `smb.conf` and fragment from the
helper's snapshots. It never deletes user files or other shares.

## Storage model

The share points at the **same** `storage/active/u<N>` directory used by the
website and WebDAV. There is no separate SMB tree:

- `DUMP/`: its real nested directories are exposed; nested files keep their
  relative folder metadata.
- `FILES/`: the website's folder hierarchy, one level per real directory.

External (SMB/WebDAV/host) filesystem changes are picked up by the reconciler
on the next cheap directory-signature scan (at most ~3 s) plus a 60 s fallback
and an open-tab refresh; the physical filesystem is the single source of
truth. Website-created folders are mirrored physically immediately.

## LAN, Tailscale and permissions

Samba binds to loopback and detected LAN interfaces. Tailscale's point-to-point
interface cannot be bound by Samba 4.19, so the optional redirect DNATs the
Tailscale IPv4 to an existing LAN listener. It is optional: a LAN-only install
never needs it. Rules are reversible with
`sudo bash ~/dumpbox/scripts/apply-tailscale-smb-redirect.sh remove`.

Authentication is mandatory (`map to guest = Never`, `read only = No` only for
valid users, `smb encrypt = required` where supported), one share per dumpbox
user plus a `dumpbox-files-<username>` alias on the same path. User isolation
comes from per-user folders plus `valid users`/`force user` matching that
account. No `NOPASSWD: ALL` rule is ever created.

## Platform notes

- Supported for automatic setup: Debian/Ubuntu/Mint (apt), Fedora/RHEL
  derivatives (dnf), openSUSE (zypper), Arch (pacman), Alpine (apk).
- UmbrelOS: `deploy/umbrel/*` is a template only and has not been validated
  upstream; install dumpbox on a supported Linux host instead.
- Docker: the container does not run `smbd`; run this host-side setup against
  the same mounted storage (see `docs/DOCKER.md`).
- Containers without iptables/NET_ADMIN, hosts with nftables-only NAT or a
  firewall manager that rewrites nat rules may need platform-specific redirect
  work; LAN access still works.

## Verification and rollback

```bash
sudo bash ~/dumpbox/scripts/setup-smb.sh verify
testparm -s /etc/samba/smb.conf | grep dumpbox
smbclient -L 127.0.0.1 -U <account> -m SMB3    # password supplied interactively
```

If deployment fails, the deploy script prints the exact recovery command;
nothing is rolled back silently. Configuration backups live in
`backups/etc-samba-*` and are retained.
