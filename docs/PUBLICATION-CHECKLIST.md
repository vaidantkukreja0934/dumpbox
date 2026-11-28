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
- [x] **Client build provenance verified.** The final AppImage and DEB were
      rebuilt from this tree with clean lockfile installs; both embed the
      recorded assets `main-C1zTDRGl.js` and `Notes-CKJ9bMJn.js`.
      `SHA256SUMS` matches the final packages. See
      [Client provenance](reference/CLIENT-PROVENANCE.md).
- [ ] **Manual acceptance — pending owner confirmation.**
      `docs/ACCEPTANCE-CHECKLIST.md` contains no recorded results. The prior
      automated test result does not establish manual acceptance. The owner
      must perform the checklist or explicitly confirm that publication may
      proceed without it; failures must be fixed or documented in
      `docs/KNOWN-LIMITATIONS.md`.
- [ ] **Owner approval — pending.** The owner must explicitly approve
      publication of the exact commit and the exact artefact checksums listed
      in `release/SHA256SUMS`.

## 2. Source tree

- [x] `SOURCE-MANIFEST.sha256` and `SOURCE-MANIFEST.digest` are regenerated
      after the last source edit, and `bash scripts/test-source-manifest.sh`
      passes.
- [x] `bash scripts/test-isolated.sh` passes on the exact tree (43/43 files,
      318/318 tests, dist drift OK).
- [x] `bash scripts/test-privacy-gates.sh` passes on the staged public tree.
- [x] `gitleaks detect --config .gitleaks.toml --no-git --source .` reports no
      leaks.
- [x] No `.env`, database, uploaded file, private report, screenshot, audit log,
      backup or editor temporary file is present in the staged public tree.
- [x] No home-directory path, personal username, Tailscale hostname, private IP
      address or machine-specific configuration appears in a public file.
- [x] `.gitignore` has been checked with an explicit ignored/untracked audit,
      not only `git status`.
- [x] `README.md`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`,
      `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `RELEASE-NOTES.md` and
      `RELEASE-MANIFEST.md` are current.
- [x] `docs/INDEX.md` links every user-facing document; 202 relative links in
      57 Markdown files, 0 broken.

## 3. Artefacts

- [x] `release/DumpBox-1.0.0-x86_64.AppImage` exists and is the primary client.
- [x] `release/dumpbox-client_1.0.0_amd64.deb` exists.
- [x] `release/dumpbox-server-1.0.0.zip` exists.
- [x] `release/SHA256SUMS` lists exactly the three public binary packages;
      desktop helpers are tracked in `SOURCE-MANIFEST.sha256` under
      `deploy/desktop/`.
- [x] `(cd release && sha256sum -c SHA256SUMS)` passes (3/3).
- [x] `unzip -t release/dumpbox-server-1.0.0.zip` passes.
- [x] The server ZIP contains no `node_modules`, `frontend/dist`, database,
      `.env`, private report or home-directory path.
- [x] The `.deb` metadata shows package `dumpbox-client`, version `1.0.0`,
      architecture `amd64`, and includes the icon, desktop entry, copyright and
      third-party notices.
- [x] The AppImage extracts to a client payload with no server files, and its
      local gateway returned HTTP 200 with a synthetic isolated `HOME`.
- [x] The provenance disclosure in `docs/reference/CLIENT-PROVENANCE.md`
      matches the shipped asset hashes and the recorded build.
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
