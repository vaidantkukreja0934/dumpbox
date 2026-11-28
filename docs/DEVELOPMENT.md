# Development setup

This is for contributors changing dumpbox source. If you just want to use it,
read [Installation](SERVER-INSTALL.md) instead.

## Prerequisites

- Node.js 22 (Node 20.19+ also works) and npm.
- Rust/Cargo and Tauri 2 system libraries if building the native client
  (WebKitGTK 4.1 and GTK 3 on Linux).

## Get started

```sh
npm ci
npm --prefix frontend ci
npm run dev
```

`npm run dev` starts the frontend (Vite) and the backend. Open the Vite URL it
prints. Note that development ports are different from the production defaults
in the installers — see [configuration](CONFIGURATION.md).

## Build the frontend

```sh
npm run build
node scripts/test-frontend-dist-drift.js
```

The build writes `frontend/dist`. The native client bundles a copy at
`native/app-dist/dumpbox`; keep the two identical (the drift check verifies
this).

## Backend tests

Run targeted tests first, then the isolated suite:

```sh
node scripts/test-migrations.js
node scripts/test-permission-acl.js
node scripts/test-app-integration.js
bash scripts/test-isolated.sh
```

Do not run the full GUI/physical acceptance suite on a machine that hosts a
production dumpbox installation; it uses disposable ports and directories for a
reason.

## Native client

```sh
cd native && npm ci
cd src-tauri && cargo check --locked
```

A full Tauri bundle build is resource-heavy (several GB of build output). Only
run it when packaging, and check free disk space first.

## Code layout

See [Architecture](ARCHITECTURE.md) for the code layout.

## Contributing

Follow [CONTRIBUTING.md](../CONTRIBUTING.md). Keep visible branding lowercase
`dumpbox`; preserve compatibility identifiers such as `DUMPBOX_*`, the package
name `dumpbox-client` and the executable `dumpbox`. Never commit `.env`,
databases, storage, session secrets, logs or backups — see
[.gitignore](../.gitignore).
