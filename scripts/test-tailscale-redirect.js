'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

// Static regression checks for the Tailscale SMB redirect helper.
// The runtime rules are kernel-resident and require root; these checks guard
// the source contract (no personal network literals, root gate, idempotence,
// reversible rollback) without touching the live firewall.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const script = fs.readFileSync(path.join(ROOT, 'scripts/apply-tailscale-smb-redirect.sh'), 'utf8');

assert.match(script, /run as root/, 'root gate required');
assert.match(script, /id -u/, 'root gate uses effective uid');
assert.match(script, /tailscale ip -4/, 'Tailscale IPv4 must be detected, not hardcoded');
assert.match(script, /dumpbox\.conf/, 'LAN listener derived from the DumpBox fragment');
assert.match(script, /DUMPBOX_SMB_REDIRECT_TARGET/, 'operator override supported');
assert.match(script, /iptables -C "\$CHAIN"/, 'rules added only when absent (idempotent)');
assert.match(script, /iptables -D "\$CHAIN"/, 'remove mode present for rollback');
assert.match(script, /for PORT in 445 139/, 'both SMB ports covered');
assert.match(script, /PREROUTING OUTPUT/, 'local-origin and inbound paths covered');
assert.doesNotMatch(script, /100\.84\.12\.11|192\.168\.29\.182/, 'no personal network values in source');

console.log('Tailscale redirect helper contract passed (no hardcoded network values, idempotent, reversible).');
