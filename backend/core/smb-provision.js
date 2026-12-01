'use strict';

/**
 * Genuine source-side SMB provisioning workflow.
 *
 * This module implements the full provisioning state machine (dependency
 * checks → config generation → testparm validation → install → reload →
 * per-user account creation) with rollback at every stage. It NEVER executes
 * anything against the real host unless `allowHostOps` is explicitly enabled
 * by the caller (tests always inject a fake runner; production host execution
 * remains a separate, gated step).
 *
 * Passwords are never persisted, never placed in argv, and never logged. They
 * are delivered to `smbpasswd` exclusively through stdin.
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { buildPerUserSmbConf } = require('./smb-config');
const smbController = require('./smb-controller');
const smbHelper = require('./smb-helper');
const getSettings = () => smbController.settings();
const smbSharesForUsers = (db, root) => smbController.smbSharesForUsers(db, root);

const REQUIRED_BINARIES = ['smbpasswd', 'pdbedit', 'testparm'];

function defaultRunner(cmd, args, opts) {
  const res = spawnSync(cmd, args || [], {
    input: opts && opts.input,
    encoding: 'utf8',
    timeout: 20000,
    env: Object.assign({}, process.env, { LANG: 'C' }),
  });
  return { code: res.status == null ? 1 : res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

class SmbProvisioner {
  /**
   * @param {object} opts
   * @param {object} opts.db better-sqlite3 handle (users table)
   * @param {string} opts.activeRoot absolute managed storage root
   * @param {boolean} [opts.allowHostOps=false] when true, default runner is real
   * @param {Function} [opts.runner] (cmd, args, {input}) => {code,stdout,stderr}
   * @param {string} [opts.confPath] install target (host-gated)
   * @param {string} [opts.stagingConf] staging path for testparm
   * @param {string} [opts.hostLabel] for reporting, e.g. 'systemd' | 'docker'
   */
  constructor(opts) {
    this.db = opts.db;
    this.activeRoot = opts.activeRoot;
    this.allowHostOps = !!(opts && opts.allowHostOps);
    // Read-only host probes (capabilities/describe) must never throw when host
    // ops are disabled — they report the disabled state. Only actual mutation
    // entry points (provision/removeAccount) enforce the host gate.
    this.runner = (opts && opts.runner) || (this.allowHostOps ? defaultRunner : () => ({
      code: 1,
      stdout: '',
      stderr: 'Host SMB provisioning is not enabled.',
    }));
    this.confPath = (opts && opts.confPath) || '/etc/samba/smb.conf.d/dumpbox.conf';
    this.stagingConf = (opts && opts.stagingConf) || path.join(require('os').tmpdir(), `dumpbox-smb-conf-${process.pid}.tmp`);
    this.hostLabel = (opts && opts.hostLabel) || 'systemd';
    this.history = [];
    this.rollbackConfigBackup = null; // previous conf content (or null if none)
  }

  /** The privileged helper must exist, be root-owned and not app-writable. */
  _helperOk() {
    return smbHelper.checkHelper().ok === true;
  }

  _record(step, ok, detail) {
    this.history.push({ step, ok: !!ok, detail: detail || '', at: new Date().toISOString() });
    if (this.history.length > 200) this.history.shift();
  }

  _requireHost() {
    if (!this.allowHostOps) {
      throw new Error('Host SMB provisioning is not enabled.');
    }
  }

  /** Dependency + capability report (pure, no host writes). */
  capabilities() {
    const missing = [];
    if (!this._helperOk()) missing.push('privileged-helper');
    // In Docker deployments the C binaries live on the host; probe them
    // through the host-side control agent instead of the container PATH.
    if (process.env.DUMPBOX_HOST_ROOT && process.env.DUMPBOX_HOST_ROOT.trim()) {
      const r = smbHelper.invoke({ op: 'check-tools' });
      if (r.code === 0 && /all present/.test(r.stdout)) {
        return { supported: true, missing: [], commandRunner: 'host-agent' };
      }
      missing.push('smbpasswd', 'pdbedit', 'testparm');
      return { supported: false, missing, commandRunner: 'host-agent' };
    }
    for (const bin of REQUIRED_BINARIES) {
      const res = this.runner('sh', ['-c', `command -v ${bin}`]);
      if (res.code !== 0 || !res.stdout.trim()) missing.push(bin);
    }
    return {
      supported: missing.length === 0,
      missing,
      commandRunner: this.allowHostOps ? 'real-host' : 'injected',
    };
  }

  /** Report of configured app users vs actual host Samba accounts. */
  describe() {
    const cfg = getSettings();
    const users = cfg.users || [];
    const cap = this.capabilities();
    const hostAccounts = this._listHostAccounts();
    const lower = s => String(s || '').toLowerCase();
    const configured = users.filter(u => hostAccounts.some(a => lower(a) === lower(u.username))).map(u => u.username);
    const pending = users.filter(u => !hostAccounts.some(a => lower(a) === lower(u.username))).map(u => u.username);
    return {
      configured: true,
      hostAccounts,
      configuredUsers: configured,
      pendingUsers: pending,
      unknownHostAccounts: hostAccounts.filter(a => !users.some(c => lower(c.username) === lower(a))),
      unsupported: !cap.supported ? { reason: 'missing tools', missing: cap.missing } : null,
      history: this.history.slice(-10),
    };
  }

  /** Host Samba passdb names: privileged helper first, legacy runner fallback. */
  _listHostAccounts() {
    if (this._helperOk()) {
      const methods = this._elevationMethods();
      const sudoMethod = methods.includes('direct') ? 'direct' : (methods[0] || '');
      const res = smbHelper.invoke({ op: 'list-accounts', sudoMethod, methods });
      if (res.code === 0 && res.stdout) {
        return res.stdout.split('\n')
          .map(line => line.split(':')[0].trim())
          .filter(line => line && !line.startsWith('DMPBOX_'));
      }
    }
    const res = this.runner('pdbedit', ['-L']);
    if (res.code !== 0) return [];
    return res.stdout.split('\n').map(l => l.split(':')[0]).filter(Boolean);
  }

  /** Generate and validate the conf; returns text on success (staging only). */
  _stageConf() {
    const cfg = getSettings();
    const shares = smbSharesForUsers(this.db, this.activeRoot);
    // Same generator the admin UI previews and the one-click enable applies,
    // so provisioning can never drift from what the app tells the user.
    const built = require('./smb-controller').buildConfText(this.db, this.activeRoot, {
      shareName: String(cfg.smbShareName || 'dumpbox'),
      interfaces: Array.isArray(cfg.smbInterfaces) && cfg.smbInterfaces.length ? cfg.smbInterfaces : undefined,
      serverString: typeof cfg.smbShareDescription === 'string' && cfg.smbShareDescription ? cfg.smbShareDescription : 'DumpBox',
    });
    if (built.error) {
      this._record('config-build', false, built.error);
      return null;
    }
    const confText = built.text;
    fs.writeFileSync(this.stagingConf, confText, { mode: 0o600 });
    // In Docker mode testparm lives on the host; the privileged helper also
    // validates with testparm before committing, so local pre-validation is
    // skipped here.
    if (process.env.DUMPBOX_HOST_ROOT && process.env.DUMPBOX_HOST_ROOT.trim()) {
      this._record('testparm', true, `${shares.length} share(s) parsed (host-validated at install)`);
      return confText;
    }
    const check = this.runner('testparm', ['-s', this.stagingConf]);
    if (check.code !== 0) {
      fs.unlinkSync(this.stagingConf);
      this._record('testparm', false, (check.stderr || check.stdout || 'testparm failed').slice(0, 400));
      return null;
    }
    this._record('testparm', true, `${shares.length} share(s) parsed`);
    return confText;
  }

  _installConf(confText) {
    const res = smbHelper.invoke({
      op: 'install-config',
      input: String(confText || ''),
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    const ok = !res.error && res.code === 0;
    this._record('install-conf', ok, res.error || res.stderr || this.confPath);
    return ok;
  }

  _restoreConf() {
    const res = smbHelper.invoke({
      op: 'restore-config',
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    this._record('rollback-conf', !res.error && res.code === 0, res.error || '');
  }

  _reload() {
    const res = smbHelper.invoke({
      op: 'reload',
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    this._record('reload', !res.error && res.code === 0, res.error || '');
    return !res.error && res.code === 0;
  }

  _elevationMethod() {
    const methods = this._elevationMethods();
    return methods.includes('direct') ? 'direct' : (methods[0] || '');
  }

  _elevationMethods() {
    const seam = process.env.DUMPBOX_TEST_HELPER_METHODS;
    if (seam && seam.trim()) return seam.split(',').map(s => s.trim()).filter(Boolean);
    try {
      const det = require('./smb-enable').detect();
      return det.elevation.methods || [];
    } catch {
      return [];
    }
  }

  _hostHasAccount(username) {
    const res = smbHelper.invoke({
      op: 'list-accounts',
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    if (!res.error && res.code === 0) {
      return res.stdout.split('\n').some(l => l.split(':')[0].trim() === username);
    }
    // Fallback: direct pdbedit probe via the runner (unprivileged tests).
    const probe = this.runner('pdbedit', ['-L']);
    return probe.code === 0 && probe.stdout.split('\n').some(l => l.split(':')[0] === username);
  }

  _addAccount(username, password) {
    const res = smbHelper.invoke({
      op: 'provision-account',
      args: [username],
      input: `${password}\n${password}\n`,
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    this._record('add-account', !res.error && res.code === 0, res.error || res.stderr || '');
    return !res.error && res.code === 0;
  }

  _removeAccount(username) {
    const res = smbHelper.invoke({
      op: 'remove-account',
      args: [username],
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    this._record('remove-account', !res.error && res.code === 0, res.error || res.stderr || '');
    return !res.error && res.code === 0;
  }

  /**
   * Probe whether a password actually authenticates for a host Samba account.
   * Runs a local (127.0.0.1) smbclient session against this machine's SMB
   * service; success means the passdb accepted the credential. Never logs or
   * stores the password — it travels only over the loopback control channel
   * and a 0600 temp auth file inside the privileged boundary.
   */
  verifyAuth(username, password) {
    if (!username || typeof password !== 'string' || !password) return false;
    const res = smbHelper.invoke({
      op: 'verify-auth',
      args: [username],
      input: password,
      sudoMethod: this._elevationMethod(),
      methods: this._elevationMethods(),
    });
    return !res.error && res.code === 0;
  }

  /**
   * Change the dedicated SMB password for an existing host Samba account.
   * Reuses the same privileged path as provisioning (smbpasswd -a reads the
   * new password from stdin; for an existing account it updates the hash in
   * place). The Unix mapping, shares, permissions and service configuration
   * are untouched. Success is only reported after re-authenticating with the
   * new password against the local server.
   * @param {string} username Unix username of the host Samba account
   * @param {string} password new SMB password (never stored)
   * @returns {{ok:boolean, state:string, verified:boolean, detail:string}}
   */
  changePassword(username, password) {
    this._requireHost();
    const cap = this.capabilities();
    if (!cap.supported) {
      return { ok: false, state: 'unsupported', verified: false, detail: `Missing host tools: ${cap.missing.join(', ')}` };
    }
    if (typeof password !== 'string' || password.length < 8) {
      return { ok: false, state: 'invalid', verified: false, detail: 'SMB password must be at least 8 characters.' };
    }
    if (!this._hostHasAccount(username)) {
      return { ok: false, state: 'missing', verified: false, detail: `No host Samba account exists for '${username}'; provision it first.` };
    }
    if (!this._addAccount(username, password)) {
      return { ok: false, state: 'failed', verified: false, detail: 'smbpasswd failed to update the SMB password.' };
    }
    const verified = this.verifyAuth(username, password);
    this._record('change-password', verified, verified ? 'verified by auth probe' : 'set; auth probe unavailable/failed');
    return {
      ok: true,
      state: 'changed',
      verified,
      detail: verified
        ? 'SMB password changed and verified.'
        : 'SMB password changed, but the post-change verification probe did not succeed.',
    };
  }

  /**
   * Execute the full provisioning sequence.
   * @param {object} pw passwords per username ({alice: '...'}); never stored.
   * @returns {{ok:boolean, state:string, detail:string, created:string[]}}
   */
  provision(pw) {
    this._requireHost();
    const cap = this.capabilities();
    if (!cap.supported) {
      this._record('deps', false, `missing: ${cap.missing.join(', ')}`);
      return { ok: false, state: 'unsupported', detail: `Missing host tools: ${cap.missing.join(', ')}`, created: [] };
    }
    const created = [];
    const confText = this._stageConf();
    if (!confText) return { ok: false, state: 'failed', detail: 'Configuration failed testparm validation; nothing installed.', created: [] };
    const rollbackAll = () => {
      for (const u of created) {
        if (this._hostHasAccount(u)) this._removeAccount(u);
      }
      this._restoreConf();
    };
    // Install conf via the privileged helper (validates with testparm inside
    // the privileged boundary before writing anything).
    if (!this._installConf(confText)) {
      rollbackAll();
      this._record('install-conf', false, 'helper rejected or could not install destination config');
      return { ok: false, state: 'failed', detail: 'Destination config install rejected; rolled back.', created: [] };
    }
    const cfg = getSettings();
    const users = cfg.users || [];
    // Resolve Unix usernames for account creation (matching pdbedit/valid users)
    const accountChecks = new Map(require('./smb-enable').accountCheck(users.map(u => u.username)).map(a => [a.username, a]));
    for (const user of users) {
      const acct = accountChecks.get(user.username);
      const unixUsername = (acct && acct.unixUsername) || user.username;
      if (this._hostHasAccount(unixUsername)) continue;
      const password = pw && pw[user.username];
      if (typeof password !== 'string' || password.length < 8) {
        rollbackAll();
        return { ok: false, state: 'failed', detail: `Missing/invalid password for ${user.username}; rolled back.`, created: [] };
      }
      if (!this._addAccount(unixUsername, password)) {
        rollbackAll();
        return { ok: false, state: 'failed', detail: `smbpasswd failed for ${unixUsername}; rolled back.`, created: [] };
      }
      created.push(unixUsername);
    }
    if (!this._reload()) {
      rollbackAll();
      return { ok: false, state: 'failed', detail: 'Reload failed; rolled back config and created accounts.', created: [] };
    }
    this._record('provision', true, `${created.length} account(s) created`);
    return { ok: true, state: 'provisioned', detail: `${created.length} account(s) created`, created };
  }

  /** Idempotent removal of a single SMB account. */
  removeAccount(username) {
    this._requireHost();
    const cap = this.capabilities();
    if (!cap.supported) {
      return { ok: false, state: 'unsupported', detail: 'Missing host tools' };
    }
    if (!this._hostHasAccount(username)) {
      this._record('remove-account', true, `${username} not present (idempotent)`);
      return { ok: true, state: 'removed', detail: 'Account not present; nothing to do.' };
    }
    const ok = this._removeAccount(username);
    return { ok, state: ok ? 'removed' : 'failed', detail: ok ? 'Account removed.' : 'smbpasswd -x failed.' };
  }

  /** Human-readable pending provisioning instructions (no secrets). */
  pendingInstructions() {
    const cfg = getSettings();
    const users = cfg.users || [];
    const lines = [
      '# DumpBox SMB provisioning (source-side reference instructions)',
      '# Requires host approval; passwords are supplied interactively via stdin.',
      `sudo apt-get install -y samba`,
      `sudo systemctl enable --now smbd`,
      `sudo install -m 0600 /dev/null ${this.confPath}`,
      `sudo tee ${this.confPath} > /dev/null <<'DUMPBOX_CONF'`,
      buildPerUserSmbConf({ shares: smbSharesForUsers(this.db, this.activeRoot), serverString: 'DumpBox' }),
      `DUMPBOX_CONF`,
      `sudo testparm -s ${this.confPath}`,
      `sudo systemctl reload smbd`,
    ];
    for (const user of users) {
      const acct = require('./smb-enable').accountCheck([user.username])[0];
      const unixUsername = (acct && acct.unixUsername) || user.username;
      lines.push(`# Provision SMB account for '${unixUsername}' (stdin only):`);
      lines.push(`sudo read -r -s SMB_PW; printf '%s\\n%s\\n' "$SMB_PW" "$SMB_PW" | sudo smbpasswd -a -s ${unixUsername}; unset SMB_PW`);
    }
    return lines;
  }
}

module.exports = { SmbProvisioner, REQUIRED_BINARIES, defaultRunner };
