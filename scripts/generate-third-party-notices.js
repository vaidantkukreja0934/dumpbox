#!/usr/bin/env node
'use strict';
/* Offline generator for the complete third-party licence register.
 * Sources: installed npm package metadata/licence files, npm lockfiles and
 * Cargo metadata (offline). No network access and no package changes. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS = [
  { dir: ROOT, label: 'Backend (server)' },
  { dir: path.join(ROOT, 'frontend'), label: 'Frontend (web client)' },
  { dir: path.join(ROOT, 'native'), label: 'Desktop tooling' }
];
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
function findLicenseFile(dir) {
  if (!fs.existsSync(dir)) return null;
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);
  const preferred = names.find(n => /^(LICENSE|LICENCE|COPYING|NOTICE)(\.|$)/i.test(n));
  return preferred ? path.join(dir, preferred) : null;
}
function packageNameFromKey(key) {
  const tail = key.split('node_modules/').pop();
  return tail.startsWith('@') ? tail.split('/').slice(0, 2).join('/') : tail.split('/')[0];
}
function collectNpm() {
  const seen = new Map();
  for (const project of PROJECTS) {
    const lockPath = path.join(project.dir, 'package-lock.json');
    if (!fs.existsSync(lockPath)) continue;
    const lockPackages = readJson(lockPath).packages || {};
    for (const [key, locked] of Object.entries(lockPackages)) {
      if (!key.startsWith('node_modules/') || !locked.version || locked.link) continue;
      const name = packageNameFromKey(key);
      const id = `${name}@${locked.version}`;
      if (seen.has(id)) { seen.get(id).projects.add(project.label); continue; }
      const pkgDir = path.join(project.dir, key);
      const metaPath = path.join(pkgDir, 'package.json');
      let meta = {};
      if (fs.existsSync(metaPath)) meta = readJson(metaPath);
      const declared = typeof locked.license === 'string' ? locked.license :
        (Array.isArray(locked.licenses) ? locked.licenses.map(x => x.type || x).join(' OR ') :
          (locked.license?.type || meta.license ||
            (Array.isArray(meta.licenses) ? meta.licenses.map(x => x.type || x).join(' OR ') : 'UNDECLARED')));
      const file = findLicenseFile(pkgDir);
      let licenseText = '';
      if (file) licenseText = fs.readFileSync(file, 'utf8').trim();
      seen.set(id, {
        name, version: locked.version, license: String(declared),
        author: typeof meta.author === 'string' ? meta.author : (meta.author?.name || ''),
        homepage: meta.homepage || '',
        licenseText, projects: new Set([project.label])
      });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}
function collectRust() {
  try {
    const raw = execFileSync('cargo', ['metadata', '--locked', '--offline', '--format-version', '1',
      '--manifest-path', path.join(ROOT, 'native/src-tauri/Cargo.toml')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(raw).packages.map(p => {
      const firstParty = p.source == null && path.resolve(p.manifest_path).startsWith(`${ROOT}${path.sep}`);
      return {
        name: `rust:${p.name}`, version: p.version,
        license: firstParty ? 'MIT (project)' : (p.license || 'UNDECLARED'),
        author: '', homepage: p.homepage || p.repository || '', licenseText: '',
        firstParty, projects: new Set([firstParty ? 'First-party Rust code' : 'Desktop (Rust)'])
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    throw new Error(`Rust dependency metadata unavailable; refusing to generate an incomplete licence inventory: ${err.message}`);
  }
}
function slug(s) { return s.replace(/[^a-z0-9]+/gi, '-').toLowerCase(); }
function main() {
  const packages = [...collectNpm(), ...collectRust()];
  // MPL crates have no per-crate text in Cargo metadata; use the bundled file.
  const mplTextPath = path.join(ROOT, 'native/MPL-2.0.txt');
  const mplText = fs.existsSync(mplTextPath) ? fs.readFileSync(mplTextPath, 'utf8').trim() : '';
  for (const p of packages) {
    if (!p.firstParty && p.license === 'MPL-2.0' && mplText) p.licenseText = mplText;
  }
  const textHashes = new Map();
  for (const p of packages) {
    if (!p.licenseText) continue;
    const hash = crypto.createHash('sha256').update(p.licenseText).digest('hex').slice(0, 12);
    p.licenseHash = hash;
    if (!textHashes.has(hash)) textHashes.set(hash, { text: p.licenseText, users: [] });
    textHashes.get(hash).users.push(`${p.name}@${p.version}`);
  }
  const index = [];
  index.push('# DumpBox — Third-Party Notices & Dependency License Inventory');
  index.push('');
  index.push('Complete offline inventory of packages installed from the npm lockfiles and');
  index.push('Rust crates in the locked Cargo dependency graph, including first-party roots.');
  index.push('Available third-party licence texts are reproduced in');
  index.push('`docs/THIRD-PARTY-LICENSE-TEXTS.md`. Both files ship in the source archive,');
  index.push('the server ZIP, the Debian client package and the Docker runtime image.');
  index.push('');
  index.push('DumpBox itself is licensed under the **MIT License**; the full text is at the');
  index.push('repository root (`LICENSE`). Third-party packages keep their own licences.');
  index.push('Rows marked `First-party Rust code` are repository-owned and covered by');
  index.push('the root licence. They are included for build-graph completeness, not as');
  index.push('third-party attributions.');
  index.push('');
  index.push('## Packages');
  index.push('');
  index.push('| Package | Version | License | Projects | Notice |');
  index.push('|---|---|---|---|---|');
  for (const p of packages) {
    const notice = p.firstParty ? 'Project source; see root `LICENSE`' :
      (p.licenseHash ? `[text](#${p.licenseHash})` : (p.license === 'UNDECLARED' ? 'identifier unavailable' : 'identifier only (no bundled text)'));
    index.push(`| ${p.name} | ${p.version} | ${p.license} | ${[...p.projects].join(', ')} | ${notice} |`);
  }
  index.push('');
  index.push('## Fonts');
  index.push('');
  index.push('- **Inter (variable)** — `@fontsource-variable/inter`, SIL Open Font License 1.1.');
  index.push('');
  index.push('## Licensing decision');
  index.push('');
  index.push('- The former `better-sqlite3-session-store@0.1.0` (GPL-3.0-only) dependency was replaced by a project-owned MIT session store with identical schema and behaviour.');
  index.push('- The former `html-to-docx@1.8.0` chain (which pulled in `virtual-dom` → `error@4.4.0`, with no published copyright notice) was replaced by a project-owned MIT converter using the MIT `docx` and `htmlparser2` packages. DOCX export is preserved.');
  index.push('- Package licence identifiers are listed individually above. No third-party licence is inferred from DumpBox\'s MIT licence; bundled licence texts are reproduced below when present in the package.');
  index.push('');

  const texts = [];
  texts.push('# DumpBox — Third-Party License Texts');
  texts.push('');
  texts.push('Generated offline from installed package files. License texts are deduplicated by');
  texts.push('content hash; each section lists every package that bundles the identical text.');
  texts.push('');
  for (const [hash, entry] of textHashes) {
    texts.push(`## <a id="${hash}"></a>License text ${hash}`);
    texts.push('');
    texts.push(`Bundled by: ${entry.users.join(', ')}`);
    texts.push('');
    texts.push('```text');
    texts.push(entry.text);
    texts.push('```');
    texts.push('');
  }
  fs.writeFileSync(path.join(ROOT, 'docs/THIRD-PARTY-NOTICES.md'), index.join('\n') + '\n');
  fs.writeFileSync(path.join(ROOT, 'docs/THIRD-PARTY-LICENSE-TEXTS.md'), texts.join('\n') + '\n');
  console.log(`Generated notices for ${packages.length} npm/Rust packages and ${textHashes.size} unique licence texts.`);
}
main();
