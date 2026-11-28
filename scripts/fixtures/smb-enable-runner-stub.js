// Stub runner for test-smb-enable.js. Never touches a real host.
// Modes (env DUMPBOX_STUB_MODE):
//   ok            → full success output with all markers
//   fail-service   → verification reports service not active
//   fail-testparm  → verification reports testparm failure
//   no-done        → script exits 0 but without the completion marker
//   script-error    → script exits 2 with stderr detail
'use strict';

const path = require('node:path');

function mode() {
  return process.env.DUMPBOX_STUB_MODE || 'ok';
}

module.exports = {
  run(cmd, args, opts) {
    const base = path.basename(String(cmd || ''));
    if (base === 'smbd') {
      return { code: 0, stdout: 'Version 4.19.5-stub\n', stderr: '' };
    }
    if (base === 'systemctl') {
      const a = (args || [])[0];
      if (a === 'show') {
        const m = mode();
        if (m === 'fail-manager') {
          return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory' };
        }
        return { code: 0, stdout: 'LoadState=loaded\nActiveState=active\nSubState=running\n', stderr: '' };
      }
      if (a === 'is-active') {
        if (mode() === 'fail-service') {
          return { code: 0, stdout: 'inactive\n', stderr: '' };
        }
        return { code: 0, stdout: 'active\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    if (base === 'testparm') {
      if (mode() === 'fail-testparm') {
        return { code: 1, stdout: '', stderr: 'Load smb config files from /x\nError loading services.\n' };
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    if (base === 'pdbedit') {
      return { code: 0, stdout: 'alice:1000:Alice\nbob:1001:Bob\n', stderr: '' };
    }
    if (base === 'command') {
      // "command -v smbd" probes → present
      return { code: 0, stdout: '/usr/sbin/smbd\n', stderr: '' };
    }
    // Everything else is the elevation command (pkexec/sudo/sh with a script).
    if (opts && opts.input) {
      return { code: 0, stdout: 'stub: input consumed, ignored\n', stderr: '' };
    }
    // Detect revert vs apply scripts by their content markers.
    for (const a of (args || [])) {
      try {
        const content = require('node:fs').readFileSync(a, 'utf8');
        if (content.includes('DMPBOX_OK_REVERTED')) {
          return { code: 0, stdout: 'DMPBOX_STEP revert-config\nDMPBOX_VERIFY_SERVICE=active\nDMPBOX_OK_REVERTED\n', stderr: '' };
        }
      } catch { /* not a readable script path */ }
    }
    const m = mode();
    if (m === 'script-error') {
      return { code: 2, stdout: '', stderr: 'stub: apply failed badly\nsome detail line\n' };
    }
    if (m === 'no-done') {
      return { code: 0, stdout: 'DMPBOX_STEP install-deps\nDMPBOX_STEP share-config\n', stderr: '' };
    }
    if (m === 'fail-service') {
      return { code: 0, stdout: 'DMPBOX_STEP install-deps\nDMPBOX_STEP share-config\nDMPBOX_STEP testparm-ok\nDMPBOX_STEP reload\nDMPBOX_VERIFY_SERVICE=inactive\nDMPBOX_VERIFY_CONF_OK=yes\nDMPBOX_VERIFY_ACCOUNTS=2\nDMPBOX_VERIFY_BINDING=ok\nDMPBOX_OK_DONE\n', stderr: '' };
    }
    if (m === 'fail-testparm') {
      return { code: 0, stdout: 'DMPBOX_STEP install-deps\nDMPBOX_STEP share-config\nDMPBOX_STEP testparm-ok\nDMPBOX_STEP reload\nDMPBOX_VERIFY_SERVICE=active\nDMPBOX_VERIFY_CONF_OK=no\nDMPBOX_VERIFY_ACCOUNTS=2\nDMPBOX_VERIFY_BINDING=ok\nDMPBOX_OK_DONE\n', stderr: '' };
    }
    // ok
    return { code: 0, stdout: 'DMPBOX_STEP install-deps\nDMPBOX_STEP share-config\nDMPBOX_STEP testparm-ok\nDMPBOX_STEP reload\nDMPBOX_BACKUP=/etc/samba/smb.conf.dumpbox-bak-20261116T000000\nDMPBOX_VERIFY_SERVICE=active\nDMPBOX_VERIFY_CONF_OK=yes\nDMPBOX_VERIFY_ACCOUNTS=2\nDMPBOX_VERIFY_BINDING=ok\nDMPBOX_OK_DONE\n', stderr: '' };
  },
};
