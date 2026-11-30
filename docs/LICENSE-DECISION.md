# Final licensing decision — DumpBox 1.0.0

## Decision

DumpBox is licensed under the **MIT License** (`LICENSE` at the repository
root). This was made practical by removing both licensing blockers from the
1.0.0 release source:

1. `better-sqlite3-session-store@0.1.0` (GPL-3.0-only) was removed and replaced
   by a project-owned session store in `backend/core/auth.js`.
2. `html-to-docx@1.8.0` and its `virtual-dom → error@4.4.0` chain were removed.
   DOCX export is preserved by a project-owned converter in
   `backend/core/html-to-docx.js`, built on the MIT-licensed `docx` and
   `htmlparser2` packages.

No GPL- or AGPL-only dependency remains in the shipped runtime or build graph.
The npm inventory also includes MIT-0, BlueOak-1.0.0, CC-BY-4.0, CC0-1.0,
CDLA-Permissive-2.0, 0BSD and dual-licensed entries such as `(MIT OR WTFPL)`;
native Rust dependencies carry MIT/Apache/BSD/MPL/Unicode/CC0/Zlib-style
identifiers (one optional LGPL-2.1-or-later alternative is not the selected
licence) and do not impose copyleft obligations on the combined MIT-licensed
work. The per-package register in `docs/THIRD-PARTY-NOTICES.md` is authoritative;
bundled texts are in `docs/THIRD-PARTY-LICENSE-TEXTS.md` and `native/MPL-2.0.txt`.
These files are mapped into the source archive, server ZIP, Debian client
package, AppImage and Docker runtime image; the AppImage and Docker payloads are
checked only at build time and remain pending until the release artifacts exist.

## Why MIT was achievable

### Session store

The GPL dependency supplied a small Express `session.Store` implementation
(230 lines) using a single `sessions(sid, sess, expire)` table. Its behaviour
was reproduced directly in the project under MIT terms:

- identical fixed SQL, schema, one-day default expiry and error-first callbacks;
- identical `set`, `get`, `destroy`, `length`, `clear`, `touch`, `all` and
  cleanup methods;
- expiry cleanup uses an unref'd, tracked timer so graceful shutdown is not
  blocked (the original package used a ref'd timer and required a monkey-patch);
- the project store is covered by the existing session/authentication tests and
  the naming of the session cookie is now explicit (`connect.sid`).

External MIT candidates were evaluated but not adopted:
`express-session-sqlite@2.1.1` is MIT but uses the `sqlite` (async) stack, was
last published in 2022 and would change the storage and shutdown behaviour;
`connect-sqlite3@0.9.18` has no licence field in its published metadata;
`sqlite-session-store` and `express-sqlite-session` do not exist on npm.
An internal store is maintained with the project, verified by its tests, and
introduces no new third-party dependency.

### DOCX export / `error@4.4.0`

`error@4.4.0` is an MIT-declared legacy package whose published tarball
contains no `LICENSE` file or copyright notice; the upstream README has only
the heading `## MIT Licenced`, the GitHub API reports `license: null`, and no
branch contains a `LICENSE` file. Its exact upstream notice is therefore
unavailable and was **not** invented.

It reached DumpBox through `html-to-docx → virtual-dom → error`. Replacing it
was preferable to shipping an attribution gap:

- `html-to-docx@1.8.0` and its `2.0.0-beta.2` pre-release both depend on
  `virtual-dom`, which depends on `error@^4.3.0`;
- `html-docx-js@0.3.1` is MIT but depends on vulnerable `jszip@2` and
  `lodash.merge@3` (3 `npm audit` findings), so it was rejected;
- the project-owned converter uses `docx@9.16.2` and `htmlparser2@10.1.0`
  (both MIT, zero `npm audit` findings) and supports the headings, paragraphs,
  emphasis, links, lists, code, quotes, checkboxes and inline images produced
  by the notes Markdown renderer.

## Obligations retained

- Every third-party package keeps its own licence; no dependency licence was
  changed or inferred without evidence.
- Bundled licence texts and notices are mapped into the source archive, server
  ZIP, Debian package, AppImage and Docker runtime image; payload verification
  for the rebuilt AppImage and Docker image is pending.
- The earlier evidence about the GPL dependency and the attribution gap is
  preserved here to explain why the release is now MIT-compatible.
