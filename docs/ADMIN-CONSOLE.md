# dumpbox Server Console

The Server Console is the administrator interface served at `/admin` (a
section of the same web application). It is organized into six sections:

- **Overview** — a guided “Get started” readiness checklist derived from real
  server state (health, storage, administrator, accounts, device access),
  plus account/active-file/Trash/share totals, storage capacity, health
  checks, and attention items that link to the affected section. Steps are
  never marked complete without evidence; host-dependent steps say
  “Awaiting host setup”.
- **Accounts** — create/edit/disable/enable/delete accounts, role assignment
  (Administrator/User), per-account quota (1–10000 GB), and password reset.
  Destructive actions require typed confirmation; an administrator cannot
  disable, demote, or delete their own account.
- **Storage** — disk usage and upload limits, account-quota enforcement
  status (reservation-based vs kernel project quotas), storage-move, SMB
  settings, and backup/restore. The legacy data-migration workflow is folded
  under an “advanced” disclosure and only appears when needed.
- **Services** — feature toggles for WebDAV, Drop Rooms, LocalDrop, and SMB;
  each service explains what it does and how devices connect. SMB shows a
  staged readiness checklist (configuration saved → Samba installed →
  accounts added → share definitions applied → service running →
  end-to-end check; host-side setup is a separate operator responsibility) and
  never claims a host step is done before the operator configures it.
- **Activity** — background jobs (with cancel) and the security/audit event
  log (with “Load older events” pagination).
- **Maintenance** — service state with start/stop/restart controls when the
  configured unit supports them, and service logs (50/100/200 lines, filter,
  copy).

## Service control

The Maintenance section reads the configured systemd unit and recent journal
entries. It supports `systemctl --user` by default, matching the user-service
installation created by `install.sh`.

- `DUMPBOX_SYSTEMD_UNIT` selects the unit name; default: `dumpbox.service`.
- `DUMPBOX_SYSTEMD_SCOPE=user` uses the current user's systemd manager
  (default).
- `DUMPBOX_SYSTEMD_SCOPE=system` uses the system manager. The service account
  must have the required permissions; dumpbox does not grant itself elevated
  privileges.

Start/stop controls are only available when the configured unit can be
queried. Stopping the same unit that serves this console disconnects the
browser; if it remains stopped, start it through the operating system's
service manager. When host control is unavailable (for example inside the
container), the section reports the feature as unsupported rather than
claiming success.

## Session cookies and sign-in throttling

Set `DUMPBOX_COOKIE_SECURE=1` when the console is served over HTTPS (including
TLS at a reverse proxy) so the session cookie is marked Secure. Do not set it
for a direct HTTP-only LAN installation, or browsers will not send the session
cookie over HTTP.

Login attempts are throttled per IP with a persistent SQLite budget (default
10 failed attempts per 15 minutes). When placing dumpbox behind a reverse
proxy, configure `DUMPBOX_TRUST_PROXY` with the exact proxy IPs/CIDRs before
relying on client-IP throttling; the app intentionally does not trust
arbitrary forwarded headers by default.

## Migration workflow

The Storage section exposes the data-migration workflow (inventory
→ bounded copy batches → verify → cutover) inside a collapsed
“Legacy storage migration (advanced)” disclosure. Cutover and rollback
require an explicit typed confirmation; they are never automatic. The
workflow uses the same engine covered by
`docs/DEVELOPMENT.md`, refuses
rollback when the destination no longer matches the verified content, and
audits every action.

## Account quotas and SMB truthfulness

The Storage section reports quota enforcement honestly: dumpbox always
enforces account limits through its own reservation-based accounting, and
the console states this as the enforcement mechanism. Kernel project quotas
are a host-level feature: the console may show that the filesystem supports
them and that project IDs are recorded, but it explicitly does **not**
claim kernel enforcement unless limits are actually configured and verified
on the host — which dumpbox never does from the UI. The kernel-enforcement
row reads “Not configured or verified on this host” whenever actual kernel
limits are absent or unknown.

The SMB card shows a staged setup checklist that separates what dumpbox can
prove from what only a host step can prove: configuration saved, Samba
installed, **SMB users configured in dumpbox**, **Samba host accounts
provisioned**, share definitions applied, service running, and an
end-to-end check on a real device. Host provisioning never runs from the
console — the generated provisioning instructions are shown for review, and
anything that needs a host step is labelled “Awaiting host setup”
rather than “Done”. A real-device connectivity check is never marked done
without an actual test result.

## Restore space safeguards

Restore uploads are staged on the target storage filesystem instead of the
default temporary directory. dumpbox reserves space before accepting the
upload and checks available space while extracting. This reduces the risk of
filling a system disk; it cannot replace a separate backup and adequate free
capacity.

## Automated updates

The console deliberately does not install arbitrary update archives. A safe
in-console updater needs a defined trusted release source, signature
verification, and rollback contract. Until that is provided, download a
release from the trusted project release process, create a fresh dumpbox
backup, and follow the documented update procedure for that installation. Do
not upload an arbitrary archive as an update.
