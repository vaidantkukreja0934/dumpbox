// Spawn override for the privileged helper in tests. Mirrors the helper's
// marker protocol so app-level tests exercise the real invoke() path (op
// whitelist, argument validation, environment sanitization, marker parsing)
// without needing root. Never used in production.
'use strict';

const fs = require('node:fs');

function logFile() {
  return process.env.DUMPBOX_TEST_HELPER_LOG || '';
}

function append(line) {
  if (!logFile()) return;
  fs.appendFileSync(logFile(), line + '\n');
}

function mode() {
  return process.env.DUMPBOX_STUB_MODE || 'ok';
}

function hostAccounts() {
  const v = process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS || '';
  const base = v ? v.split(',').map(s => s.trim()).filter(Boolean) : [];
  const stateFile = process.env.DUMPBOX_TEST_HELPER_STATE_FILE;
  if (stateFile) {
    try {
      const text = fs.readFileSync(stateFile, 'utf8');
      for (const line of text.split('\n')) {
        const name = line.trim();
        if (name && !base.includes(name)) base.push(name);
      }
    } catch {}
  }
  return base;
}

function rememberAccount(name, present) {
  const stateFile = process.env.DUMPBOX_TEST_HELPER_STATE_FILE;
  if (!stateFile) return;
  let names = [];
  try { names = fs.readFileSync(stateFile, 'utf8').split('\n').map(s => s.trim()).filter(Boolean); } catch {}
  if (present) { if (!names.includes(name)) names.push(name); }
  else names = names.filter(n => n !== name);
  fs.writeFileSync(stateFile, names.join('\n') + (names.length ? '\n' : ''));
}

module.exports = {
  spawn(cmd, args, opts) {
    const OPS = new Set(['ping', 'verify-self', 'install-config', 'backup-config', 'remove-config', 'restore-config', 'reload', 'start', 'restart', 'provision-account', 'remove-account', 'list-accounts', 'install-packages']);
    const flat = args.map(String);
    const opIdx = flat.findIndex(a => OPS.has(a));
    const op = opIdx >= 0 ? flat[opIdx] : 'undefined';
    const opArgs = opIdx >= 0 ? flat.slice(opIdx + 1) : [];
    const input = (opts && opts.input) || '';
    append(`OP ${op} ARGS ${JSON.stringify(opArgs)} INPUT_LEN ${input.length} ENV_SECRET ${(opts && opts.env && opts.env.DUMPBOX_TEST_SAMPLE_SECRET) || '<unset>'}`);

    const fail = (msg) => ({ code: 1, stdout: '', stderr: `DMPBOX_ERROR ${msg}\n` });

    switch (op) {
      case 'ping':
        return { code: 0, stdout: 'DMPBOX_OK_PING\n', stderr: '' };
      case 'verify-self':
        return { code: 0, stdout: 'DMPBOX_OK_VERIFY_SELF\n', stderr: '' };
      case 'install-config': {
        if (process.env.DUMPBOX_TEST_HELPER_FAIL_INSTALL === '1') return fail('install rejected');
        const m = mode();
        if (m === 'script-error') return { code: 2, stdout: '', stderr: 'stub: apply failed badly\nsome detail line\n' };
        if (m === 'no-done') return { code: 0, stdout: 'DMPBOX_STATE_INSTALLED\n', stderr: '' };
        if (m === 'fail-service' || m === 'fail-testparm') {
          return { code: 0, stdout: 'DMPBOX_STATE_INSTALLED\nDMPBOX_OK_INSTALL_CONFIG\n', stderr: '' };
        }
        return { code: 0, stdout: `DMPBOX_BACKUP=/tmp/smb.conf.dumpbox-bak-20261118T000000\nDMPBOX_STATE_INSTALLED\nDMPBOX_OK_INSTALL_CONFIG\n`, stderr: '' };
      }
      case 'backup-config':
        return { code: 0, stdout: 'DMPBOX_OK_BACKUP_CONFIG\n', stderr: '' };
      case 'install-packages':
        if (process.env.DUMPBOX_TEST_HELPER_FAIL_INSTALL_PKGS === '1') return fail('apt install failed');
        return { code: 0, stdout: 'DMPBOX_STATE_PACKAGES_INSTALLED\nDMPBOX_OK_INSTALL_PACKAGES\n', stderr: '' };
      case 'remove-config':
        return { code: 0, stdout: 'DMPBOX_STATE_REMOVED\nDMPBOX_OK_REMOVE_CONFIG\n', stderr: '' };
      case 'restore-config':
        return { code: 0, stdout: 'DMPBOX_STATE_RESTORED\nDMPBOX_OK_RESTORE_CONFIG\n', stderr: '' };
      case 'reload':
        return { code: 0, stdout: 'DMPBOX_STATE_RELOADED\nDMPBOX_OK_RELOAD\n', stderr: '' };
      case 'start':
      case 'restart':
        if (process.env.DUMPBOX_TEST_HELPER_FAIL_SERVICE === '1') return fail('systemctl restart failed');
        return { code: 0, stdout: 'DMPBOX_SERVICE_STATE=active\nDMPBOX_OK_SERVICE\n', stderr: '' };
      case 'provision-account': {
        if (process.env.DUMPBOX_TEST_HELPER_FAIL_ACCOUNT === '1') return fail('smbpasswd -a failed');
        const u = opArgs[0];
        if (!u || /^[A-Za-z0-9_.-]{1,80}$/.test(u) === false) return fail('invalid username');
        if (!input.includes('\n')) return fail('missing stdin password');
        rememberAccount(u, true);
        return { code: 0, stdout: 'DMPBOX_OK_ACCOUNT_ADDED\n', stderr: '' };
      }
      case 'remove-account': {
        const u = opArgs[0];
        if (u) rememberAccount(u, false);
        return { code: 0, stdout: 'DMPBOX_OK_ACCOUNT_REMOVED\n', stderr: '' };
      }
      case 'list-accounts':
        return { code: 0, stdout: hostAccounts().map(u => `${u}:1000:test`).join('\n') + '\nDMPBOX_OK_LIST_ACCOUNTS\n', stderr: '' };
      default:
        return fail(`unknown operation '${op}'`);
    }
  },
};
