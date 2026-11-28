#!/usr/bin/env node
'use strict';
/*
 * DumpBox operator utility: manage the trusted SMB interface/networks setting
 * through the product's own settings store (never hand-edit server-settings.json).
 *
 * Usage:
 *   node scripts/set-smb-interfaces.js --automatic
 *   node scripts/set-smb-interfaces.js --interfaces "192.168.1.0/24, eth0"
 *   node scripts/set-smb-interfaces.js --interfaces "0.0.0.0/0" --confirm-public-binding \
 *     --confirm-public-binding-token <token printed on the first refusal>
 *   node scripts/set-smb-interfaces.js --show
 */
const settings = require('../backend/core/server-settings');
const { assertPublicBindingConfirmation } = require('../backend/core/smb-config');

function hostInterfacesForConfirmation() {
  try {
    const detected = require('../backend/core/smb-enable').detect();
    return (detected && detected.networks && detected.networks.hostInterfaces) || [];
  } catch {
    return [];
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--show')) {
    const s = settings.get();
    console.log(JSON.stringify({ smbEnabled: s.smbEnabled, smbShareName: s.smbShareName, smbInterfaces: s.smbInterfaces }, null, 2));
    return;
  }
  if (args.includes('--automatic')) {
    // null (not []) means "resolve from trusted host interfaces at runtime".
    // An empty list would generate `interfaces =` and bind every interface.
    const next = settings.save({ smbInterfaces: null });
    console.log('Saved automatic interface discovery (smbInterfaces=null).');
    console.log(JSON.stringify({ smbEnabled: next.smbEnabled, smbShareName: next.smbShareName, smbInterfaces: next.smbInterfaces }, null, 2));
    return;
  }
  const flag = '--interfaces';
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    const list = String(args[idx + 1]).split(',').map(x => x.trim()).filter(Boolean);
    const tokenIndex = args.indexOf('--confirm-public-binding-token');
    const body = {
      confirmPublicBinding: args.includes('--confirm-public-binding'),
      confirmPublicBindingToken: tokenIndex !== -1 ? args[tokenIndex + 1] : undefined
    };
    const confirmation = assertPublicBindingConfirmation(list, body, hostInterfacesForConfirmation());
    if (!confirmation.ok) {
      console.error(confirmation.code + ': ' + confirmation.error);
      console.error('Confirmation token for this exact list: ' + confirmation.confirmationToken);
      process.exit(3);
    }
    const next = settings.save({ smbInterfaces: list });
    console.log('Saved explicit interface list: ' + JSON.stringify(next.smbInterfaces));
    return;
  }
  console.error('Usage: set-smb-interfaces.js --automatic | --interfaces "…" | --show');
  process.exit(2);
}

main();
