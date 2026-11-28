'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// Test-only shim: the SMB root guard locks user subtree parents to 0500 so
// disposable fixtures cannot be removed recursively while locked. Unlock any
// u<id> directories before recursive removal. Never loaded in production.
const fs = require('node:fs');
const path = require('node:path');
const orig = fs.rmSync;

function unlockSubtrees(dir, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (/^u\d+$/.test(entry.name)) {
      try { fs.chmodSync(full, 0o700); } catch {}
    }
    unlockSubtrees(full, depth + 1);
  }
}

fs.rmSync = function patchedRmSync(target, options) {
  if (options && options.recursive) {
    try { unlockSubtrees(String(target)); } catch {}
  }
  return orig.apply(this, arguments);
};
