# Contributing to dumpbox

Thanks for helping improve dumpbox. This document explains how to propose a
change and what to expect.

## Before you start

- Read the [overview](docs/OVERVIEW.md), [architecture](docs/ARCHITECTURE.md)
  and [development setup](docs/DEVELOPMENT.md).
- Check [Known limitations](docs/KNOWN-LIMITATIONS.md) and open issues to avoid
  duplicating work.
- For a security defect, **do not** open a public issue — follow
  [SECURITY.md](SECURITY.md).

## Reporting bugs

Use the bug report issue template. Include:

- what you expected and what happened;
- exact steps to reproduce;
- version of dumpbox and your OS/browser;
- relevant output of `./doctor.sh` (it contains no secrets).

**Never** paste real passwords, session cookies, device tokens, `.env` files,
private hostnames, IP addresses or personal file contents. Use synthetic
examples.

## Suggesting features

Use the feature request template. Explain the problem you are solving, not just
the solution you want. Remember that dumpbox deliberately keeps the server and
client separate; proposals that merge them or add a server to the client will
not be accepted.

## Making a change

1. Fork the repository and create a small, focused branch.
2. Follow the surrounding code style. Keep visible branding exactly lowercase
   `dumpbox`. Preserve compatibility identifiers (`DUMPBOX_*`, package name
   `dumpbox-client`, executable `dumpbox`, API headers).
3. Add or update a focused test for non-trivial logic. Run targeted tests first:

   ```sh
   node scripts/test-migrations.js
   node scripts/test-permission-acl.js
   node scripts/test-app-integration.js
   ```

4. Then run the appropriate broader check (`bash scripts/test-isolated.sh`,
   frontend Vitest, `npm run build`, `node scripts/test-frontend-dist-drift.js`).
5. Do not commit `.env`, databases, storage, session secrets, logs, backups or
   build output. See [.gitignore](.gitignore).

## Commit and pull request

- Write a clear commit message describing the change and why.
- Open a pull request using the template. Link the issue it addresses.
- State exactly what you tested and on what environment. Distinguish tested,
  container-tested, config-validated and not-tested — do not claim a result you
  did not obtain.
- Keep changes minimal; avoid redesigns unrelated to the issue.

## Licensing of contributions

dumpbox is MIT. By submitting a contribution you agree that it is licensed
under MIT, and that you have the right to submit it. Do not copy code from
other projects unless its licence is compatible and you include the required
attribution in [third-party notices](docs/THIRD-PARTY-NOTICES.md). Do not invent
copyright ownership, author names or dates.

## Code of conduct

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
