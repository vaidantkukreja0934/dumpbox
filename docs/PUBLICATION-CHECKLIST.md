# Publication checklist — DumpBox 1.0.0

This is the final publication gate for DumpBox 1.0.0. It records verified
pre-publication checks and owner actions. Unchecked owner actions remain
pending. No package has been submitted to any store or copied to removable
media.

Do not start until every **blocker** below is resolved or explicitly accepted
in writing by the owner.

## 1. Blockers

- [x] **Licensing decision recorded.** DumpBox is MIT; the GPL-3.0-only session
      store and the `error@4.4.0` attribution gap were removed. See
      [License decision](LICENSE-DECISION.md) and the complete register in
      [Third-party notices](THIRD-PARTY-NOTICES.md).
- [ ] **Client build provenance — pending rebuild evidence.** No AppImage,
      DEB or `SHA256SUMS` exists in this source tree. The recorded hashes and
      embedded asset names in
      [Client provenance](reference/CLIENT-PROVENANCE.md) must be re-verified
      when the release artifacts are built.
- [ ] **Manual acceptance — pending owner confirmation.** The comprehensive
      human test plan is `docs/MANUAL-ACCEPTANCE-PLAN.md` (the shorter
      `docs/ACCEPTANCE-CHECKLIST.md` remains as a sign-off summary). Neither
      contains recorded results. The prior automated test result does not
      establish manual acceptance. The owner must perform the plan — including
      the release-blocking move/copy content-download tests in section F — or
      explicitly confirm that publication may proceed without it; failures
      must be fixed or documented in `docs/KNOWN-LIMITATIONS.md`. The
      move/copy content-download source fix is integrated and locally verified
      (`scripts/test-file-path-resolution.js`), but clean-environment and human
      verification are still pending.
- [ ] **Owner approval — pending.** The owner must explicitly approve
      publication of the exact commit and the exact artefact checksums listed
      in `release/SHA256SUMS`.

## 2. Source tree

- [x] `SOURCE-MANIFEST.sha256` and `SOURCE-MANIFEST.digest` were regenerated
      from the public source staging tree built by
      `scripts/build-public-source.sh` after the last source edit (including
      `assets/screenshots/`); `sha256sum -c SOURCE-MANIFEST.sha256` and
      `bash scripts/test-source-manifest.sh` pass at the source root.
- [x] `bash scripts/test-isolated.sh` re-run locally after the Phase 1–5 edits
      and exited 0 (43/43 frontend test files, 319/319 tests, all backend and
      release-archive/Docker-installer checks passing). Asset parity
      (`scripts/test-frontend-dist-drift.js`) is a separate CI step after both
      `npm run build` and `npm --prefix native run build:web`; locally it cannot
      run until those gitignored build outputs exist.
- [x] `bash scripts/test-privacy-gates.sh` passes. It is a regression test with
      synthetic fixtures: hidden/ignored matches and scanner-script matches in
      temporary trees. It does not scan this repository. The staged public tree
      is scanned by `scripts/build-public-source.sh` and
      `scripts/test-release-archive.sh`; an unfiltered scan of the raw working
      tree also sees ignored `native/transport/target/` and Git worktree
      metadata and is not a release gate.
- [x] `gitleaks detect --config .gitleaks.toml --no-git --source .` reports no
      leaks. The configuration exempts only generated dependency/compiler output
      (`node_modules/`, `target/`, `dist/`, `app-dist/`) and exact known-fake
      fixture values; every source and test file is scanned.
- [x] No `.env`, database, uploaded file, private report, audit log, backup or
      editor temporary file is present in the staged public tree. The reviewed
      UI screenshots in `assets/screenshots/` are intentional public assets and
      are included in `SOURCE-MANIFEST.sha256`.
- [x] No home-directory path, personal username, Tailscale hostname, private IP
      address or machine-specific configuration appears in a public file,
      except documented synthetic private-IP fixtures in tests and implementation
      samples, which are excluded by name by `scripts/privacy-scan.sh`.
- [x] `.gitignore` has been checked with an explicit ignored/untracked audit,
      not only `git status`.
- [x] `README.md`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`,
      `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `RELEASE-NOTES.md` and
      `RELEASE-MANIFEST.md` are current.
- [x] `docs/INDEX.md` links every user-facing document; local validation found
      0 broken relative Markdown links across the public Markdown files
      (excluding HTML image tags).

## 3. Artefacts

- [ ] `release/DumpBox-1.0.0-x86_64.AppImage` — not present in this source
      tree; to be built and verified before release (primary client).
- [ ] `release/dumpbox-client_1.0.0_amd64.deb` — not present in this source
      tree; to be built and verified before release.
- [ ] `release/dumpbox-server-1.0.0.zip` — not present in this source tree;
      to be built and verified before release.
- [ ] `release/SHA256SUMS` will list exactly the three public binary packages
      when generated at release freeze time; desktop helpers are tracked in
      `SOURCE-MANIFEST.sha256` under `deploy/desktop/`.
- [ ] `(cd release && sha256sum -c SHA256SUMS)` — pending artifact build.
- [ ] `unzip -t release/dumpbox-server-1.0.0.zip` — pending artifact build.
- [ ] The server ZIP must be checked to contain no `node_modules`,
      `frontend/dist`, database, `.env`, private report or home-directory path
      (pending build).
- [x] The packaged copyright source `native/src-tauri/deb/copyright` declares
      MIT and matches the root `LICENSE`; `tauri.conf.json` maps it and the
      third-party notices into the `.deb` and maps the MIT/MPL/notices into
      all bundles, including the AppImage. No package has been built or
      inspected in this phase; payload checks are pending in the release
      workflow.
- [ ] The AppImage must be checked to extract to a client payload with no server
      files and with the licence payload present (pending build). The historical
      RC isolated-`HOME` HTTP 200 observation is not evidence for the rebuilt
      artifact; the runtime smoke test must be repeated on the final package.
- [ ] The provenance disclosure in `docs/reference/CLIENT-PROVENANCE.md` must be
      re-verified against the built asset hashes (pending build).
- [x] The official icon is the black `#000000` background with the white
      `#FFFFFF` cube, in the application, favicon, AppImage, `.deb`, desktop
      launcher and release artwork.

## 4. Version and notes

- [x] Version `1.0.0` is consistent in `package.json`, `frontend/package.json`,
      `native/package.json`, `native/src-tauri/tauri.conf.json` and
      `native/src-tauri/Cargo.toml`.
- [x] `CHANGELOG.md` has one `1.0.0` boundary marked pending publication; set
      the actual release date when the release is published.
- [x] `RELEASE-NOTES.md` describes user-visible changes, known limitations and
      installation pointers without private details.
- [x] The intended release tag name is `v1.0.0`; the tag has not been created.
- [x] No claim says Fedora, Arch, Pop!_OS or a second machine was tested when
      it was not. See `docs/PLATFORM-MATRIX.md`.

## 5. Repository setup (owner action)

The public repository is
`https://github.com/vaidantkukreja0934/dumpbox` under owner
`vaidantkukreja0934`.

- [x] The public repository named `dumpbox` exists under the owner's account.
- [ ] Confirm the licence shown by GitHub is MIT.
- [x] Confirm the default branch name (`main`) and its active ruleset
      (`Protect main (DumpBox 1.0.0)`, id `28309659`).
- [ ] Push the approved commit.
- [ ] Confirm `.github/workflows/ci.yml`, `security.yml` and `release.yml` are
      present and their first runs pass.
- [ ] Confirm issue templates and the pull-request template render correctly.
- [ ] Enable GitHub private vulnerability reporting and verify that the
      `Security → Report a vulnerability` path works. `SECURITY.md` documents
      this intended channel; the setting is not claimed as enabled.

## 6. Release creation (owner action)

- [ ] Create tag `v1.0.0` on the approved commit.
- [ ] Create a GitHub release titled `DumpBox 1.0.0`.
- [ ] Attach exactly:
      `DumpBox-1.0.0-x86_64.AppImage`,
      `dumpbox-client_1.0.0_amd64.deb`,
      `dumpbox-server-1.0.0.zip`,
      `SHA256SUMS`.
- [ ] Paste or link `RELEASE-NOTES.md`.
- [ ] Publish the release only after the assets finish uploading and the
      checksums in the release body match the attached `SHA256SUMS`.
- [ ] Download each attached asset once and verify its checksum against the
      published file.

## 7. Explicitly out of scope

Do not do any of these without a separate, explicit decision:

- Submit DumpBox to any app store.
- Copy artefacts to a USB drive or other removable media.
- Publish a Docker image to a registry.
- Announce the release on social media or mailing lists.
- Change the project licence.
- Rewrite Git history or force-push.

## 8. Post-publication

- [ ] Verify the release page renders and the download links work while logged
      out.
- [ ] Verify `SHA256SUMS` from a second machine.
- [ ] Watch the issue tracker and security contact for the first week.
- [ ] Record the published commit hash and asset checksums in the project's
      private release log.
