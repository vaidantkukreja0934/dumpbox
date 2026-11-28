# dumpbox vVERSION

Release date: YYYY-MM-DD

## What's new

- Summarise user-visible changes in plain language.

## Fixed

- Bugs fixed, with the issue number where relevant.

## Changed

- Behavioural or packaging changes operators should know about.

## Supported in this release

- Server: `dumpbox-server-VERSION.zip` (generic Linux x86_64 with Docker).
- Client (primary): `DumpBox-VERSION-x86_64.AppImage` (Linux x86_64, single file).
- Client (additional): `dumpbox-client_VERSION_amd64.deb` (Debian-family).
- UmbrelOS: prepared template, not yet submitted/verified.

## Verify your download

```sh
sha256sum -c SHA256SUMS
```

Every file should report `OK`. Do not install a file that fails verification.

## Known limitations

- No encryption at rest; TLS protects transport only.
- RPM, Flatpak and Arch packages are not built. The AppImage and .deb are built
  from the included source; clean-host installation is not verified.
- UmbrelOS app is not submitted or device-verified.
- See [Known limitations](../../docs/KNOWN-LIMITATIONS.md) for the full list.

## Upgrading

Update the server first, then clients. See
[Updates & rollback](../../docs/UPDATES-AND-ROLLBACK.md). Back up before upgrading.

## Contributors

Thank you to everyone who contributed. Contributors are listed by their GitHub
handles only; no real names or identities are inferred.
