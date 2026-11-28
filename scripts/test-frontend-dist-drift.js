#!/usr/bin/env node
process.env.DUMPBOX_TEST_FIXTURE = '1';
// P9: frontend/dist must be byte-identical to the packaged native webview copy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const dist = path.join(ROOT, 'frontend', 'dist');
const appDist = path.join(ROOT, 'native', 'app-dist', 'dumpbox');
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out.sort();
}
const rel = p => path.relative(dist, p);
const distFiles = walk(dist).map(rel);
const appFiles = walk(appDist).map(rel);
let bad = 0;
for (const f of distFiles) {
  if (!fs.existsSync(path.join(appDist, f))) { console.error(`MISSING in app-dist: ${f}`); bad++; continue; }
  if (sha(path.join(dist, f)) !== sha(path.join(appDist, f))) { console.error(`DRIFT: ${f}`); bad++; }
}
for (const f of appFiles) {
  if (!fs.existsSync(path.join(dist, f)) && f !== 'index.html') { console.error(`EXTRA in app-dist: ${f}`); bad++; }
}
if (bad) { console.error(`dist drift: ${bad} mismatch(es)`); process.exit(1); }
console.log(`dist drift OK: ${distFiles.length} files identical (${appFiles.length} files in app-dist)`);
