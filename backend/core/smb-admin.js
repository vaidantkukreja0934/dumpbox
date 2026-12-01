'use strict';

/**
 * Admin routes for the SMB controller. Host provisioning is never performed
 * here — only configuration state, credential model and status are managed.
 */

const smb = require('./smb-controller');
const { wrapV1Envelope } = require('./v1-envelope');
const { SmbProvisioner } = require('./smb-provision');
const smbEnable = require('./smb-enable');
const { resolveSambaRunAccount } = require('./smb-account');

/**
 * Resolve the Unix account Samba should force for generated shares from the
 * configured DumpBox SMB user + storage ownership. Never derived from the
 * caller's euid (which is root under pkexec/privileged elevation).
 */
function resolveRunUser(db, activeRoot) {
  const cfg = smb.settings();
  const configured = cfg.users.find(user => user && typeof user.username === 'string');
  let userId = null;
  if (configured) {
    const row = db.prepare('SELECT id FROM users WHERE username=?').get(configured.username);
    if (row) userId = row.id;
  }
  return resolveSambaRunAccount({
    configuredUsername: configured ? configured.username : '',
    userId,
    activeRoot,
    passwdPath: process.env.DUMPBOX_TEST_PASSWD_PATH || require('./smb-enable').hostPath('/etc/passwd'),
    override: process.env.DUMPBOX_SMB_RUN_USER || '',
  });
}

function createProvisioner({ db, ACTIVE }) {
  let runner;
  const seam = process.env.DUMPBOX_TEST_SMB_RUNNER;
  if (seam) {
    try { runner = require(require('node:path').resolve(seam)).run; }
    catch { runner = undefined; }
  }
  return new SmbProvisioner({
    db,
    activeRoot: ACTIVE,
    allowHostOps: process.env.DUMPBOX_ALLOW_HOST_SMB === '1',
    ...(runner ? { runner } : {}),
    // Test-only seams so isolated integration tests never touch host paths.
    ...(process.env.DUMPBOX_TEST_SMB_CONF_PATH ? { confPath: process.env.DUMPBOX_TEST_SMB_CONF_PATH } : {}),
    ...(process.env.DUMPBOX_TEST_SMB_STAGING_CONF ? { stagingConf: process.env.DUMPBOX_TEST_SMB_STAGING_CONF } : {}),
  });
}

module.exports = function registerSmbAdmin({ app, admin, auth, db, audit, ACTIVE }) {
  const recordAudit = (req, action, targetType, targetId, result = 'success') => {
    if (!audit?.record) return;
    try { audit.record(req, { action, targetType, targetId, result }); }
    catch (error) { throw Object.assign(new Error('Audit service is unavailable'), { status: 503 }); }
  };
  // Host-mutation audits must never flip a successful operation into a client-
  // visible failure, and failed operations must still be audited.
  const safeAudit = (req, action, targetType, targetId, result) => {
    try { recordAudit(req, action, targetType, targetId, result); } catch {}
  };

  const provisioner = createProvisioner({ db, ACTIVE });

  // v1 aliases must reply with the machine-readable envelope.
  app.use(['/api/v1/admin/smb'], (req, res, next) =>
    wrapV1Envelope()(req, res, next));

  app.get(['/api/admin/smb/status', '/api/v1/admin/smb/status'], admin, (req, res) => {
    try {
      const state = smb.status({ db, activeRoot: ACTIVE });
      const ps = provisioner.describe();
      recordAudit(req, 'admin.smb.status.read', 'smb', 'status');
      res.set('Cache-Control', 'no-store').json({
        smb: {
          ...state,
          hostProvisioning: {
            supported: ps.unsupported ? false : true,
            unsupported: ps.unsupported,
            configuredUsers: ps.configuredUsers,
            pendingUsers: ps.pendingUsers,
            unknownHostAccounts: ps.unknownHostAccounts,
            hostAccounts: ps.hostAccounts.length,
          },
        },
      });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not read SMB status' });
    }
  });

  app.post(['/api/admin/smb/provision', '/api/v1/admin/smb/provision'], admin, (req, res) => {
    try {
      const passwords = (req.body && req.body.passwords) || {};
      if (typeof passwords !== 'object' || Array.isArray(passwords)) {
        return res.status(400).json({ error: 'passwords must be an object of username → password', code: 'INVALID_PASSWORDS' });
      }
      if (!provisioner.allowHostOps) {
        return res.status(409).json({ error: 'Host SMB provisioning is disabled (DUMPBOX_ALLOW_HOST_SMB=1 required).', code: 'HOST_SMB_DISABLED' });
      }
      let hostInterfaces = [];
      try { hostInterfaces = require('./smb-enable').detect().networks.hostInterfaces || []; } catch {}
      const current = require('./smb-config').assertPublicBindingConfirmation(require('./smb-controller').settings().interfaces, req.body || {}, hostInterfaces);
      if (!current.ok) return res.status(400).json({ error: current.error, code: current.code, requiresConfirmation: true, confirmationToken: current.confirmationToken, dangerousInterfaces: current.dangerousInterfaces });
      let result;
      try {
        result = provisioner.provision(passwords);
      } catch (err) {
        safeAudit(req, 'admin.smb.provision', 'smb', 'provision', 'failed');
        console.error('[DumpBox] SMB host provisioning failed:', err);
        return res.status(409).json({ error: 'Host provisioning failed', code: 'HOST_SMB_FAILED' });
      }
      if (!result.ok) {
        safeAudit(req, 'admin.smb.provision', 'smb', 'provision', 'failed');
        return res.status(409).json({ error: result.detail || 'Host provisioning failed', code: 'HOST_SMB_FAILED' });
      }
      safeAudit(req, 'admin.smb.provision', 'smb', 'provision', 'success');
      const statusCode = result.ok ? 200 : 409;
      res.status(statusCode).json({ ok: result.ok, state: result.state, created: result.created, detail: result.detail });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not run SMB provisioning' });
    }
  });

  app.put(['/api/admin/smb/config', '/api/v1/admin/smb/config'], admin, (req, res) => {
    try {
      let hostInterfaces = [];
      try { hostInterfaces = require('./smb-enable').detect().networks.hostInterfaces || []; } catch {}
      const { value, error, code, requiresConfirmation, confirmationToken, dangerousInterfaces } = smb.validateConfigPatch(req.body || {}, { db, activeRoot: ACTIVE, hostInterfaces, body: req.body || {} });
      if (error) return res.status(400).json({ error, ...(code ? { code } : {}), ...(requiresConfirmation ? { requiresConfirmation: true, confirmationToken, dangerousInterfaces } : {}) });
      const settings = require('./server-settings');
      const patch = {};
      if (value.enabled !== undefined) patch.smbEnabled = value.enabled;
      if (value.interfaces !== undefined) patch.smbInterfaces = value.interfaces;
      if (value.shareName !== undefined) patch.smbShareName = value.shareName;
      if (value.description !== undefined) patch.smbShareDescription = value.description;
      if (value.sharedFolders !== undefined) patch.smbSharedFolders = value.sharedFolders;
      settings.save(patch);
      recordAudit(req, 'admin.smb.config.update', 'smb', 'config');
      res.set('Cache-Control', 'no-store').json({ ok: true, smb: smb.status({ db, activeRoot: ACTIVE }) });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({
        error: status === 400 ? error.message : 'Could not save SMB configuration',
        ...(error.code ? { code: error.code } : {})
      });
    }
  });

  // ---- Folder tree over the real storage (never host paths) ----

  app.get(['/api/admin/smb/folders', '/api/v1/admin/smb/folders'], admin, (req, res) => {
    try {
      const tree = smb.folderTree(db, ACTIVE, { path: req.query.path });
      if (tree.error) {
        const status = tree.code === 'invalid-path' ? 400
          : tree.code === 'forbidden' ? 403
          : tree.code === 'not-found' ? 404
          : tree.code === 'no-admin' ? 409
          : 500;
        return res.status(status).json({ error: tree.error, code: tree.code ? tree.code.toUpperCase().replace(/-/g, '_') : undefined });
      }
      recordAudit(req, 'admin.smb.folders.read', 'smb', 'folders');
      res.set('Cache-Control', 'no-store').json({ ok: true, tree });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not read the storage tree' });
    }
  });

  app.get(['/api/admin/smb/health', '/api/v1/admin/smb/health'], admin, (req, res) => {
    try {
      const report = smb.health({ db, activeRoot: ACTIVE });
      recordAudit(req, 'admin.smb.health.read', 'smb', 'health');
      res.set('Cache-Control', 'no-store').json({ ok: true, health: report });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not run the SMB health check' });
    }
  });

  // ---- Service control (explicit confirmation + OS elevation) ----

  app.post(['/api/admin/smb/service', '/api/v1/admin/smb/service'], admin, (req, res) => {
    try {
      const body = req.body || {};
      const action = String(body.action || '').trim();
      const sudoMethod = String(body.sudoMethod || '').trim();
      if (!['reload', 'start', 'restart'].includes(action)) {
        return res.status(400).json({ error: 'action must be one of: reload, start, restart', code: 'INVALID_ACTION' });
      }
      if (action !== 'reload' && body.confirm !== true) {
        return res.status(400).json({ error: 'Confirmation is required to control the Samba service', code: 'CONFIRM_REQUIRED' });
      }
      if (!['direct', 'pkexec', 'sudo'].includes(sudoMethod)) {
        return res.status(400).json({ error: 'sudoMethod must be one of: direct, pkexec, sudo', code: 'INVALID_SUDO_METHOD' });
      }
      const det = smbEnable.detect();
      if (det.smbSoftware.installed !== true) {
        return res.status(409).json({ error: 'Samba is not installed on this host', code: 'SMB_NOT_INSTALLED' });
      }
      if (det.service.systemdAvailable !== true) {
        return res.status(409).json({ error: 'No supported service manager (systemd) is available for Samba on this host', code: 'SERVICE_MANAGER_UNSUPPORTED' });
      }
      // Daemon-wide start/restart would briefly interrupt unrelated host shares
      // (e.g. an existing [Movies] share). Reload applies config without
      // disconnecting clients and is always available; start/restart are only
      // available when DumpBox's fragment is the only configured share set.
      const unrelated = (det.config && det.config.unrelatedShares) || [];
      if (action !== 'reload' && unrelated.length > 0) {
        return res.status(409).json({
          error: `Host Samba serves unrelated shares (${unrelated.slice(0, 5).join(', ')}) — daemon-wide ${action} would briefly interrupt them. Use Reload, or manage the host service directly.`,
          code: 'UNRELATED_SHARES_PRESENT',
          shares: unrelated,
        });
      }
      // Use reload for config changes; start/restart require confirm and act on whole daemon
      const result = smbEnable.serviceControl({ action, sudoMethod, det });
      safeAudit(req, `admin.smb.service.${action}`, 'smb', 'service', result.ok ? 'success' : 'failed');
      if (!result.ok) {
        return res.status(409).json({ error: result.error, code: 'SERVICE_CONTROL_FAILED', state: result.state });
      }
      res.set('Cache-Control', 'no-store').json({ ok: true, state: result.state });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not control the Samba service' });
    }
  });

  app.put(['/api/admin/smb/users', '/api/v1/admin/smb/users'], admin, (req, res) => {
    try {
      const { value, error } = smb.validateUserPatch(db, req.body || {});
      if (error) return res.status(400).json({ error });
      const settings = require('./server-settings');
      const current = settings.get().smbUsers || [];
      const next = current.filter(user => user.username !== value.username);
      next.push(value);
      settings.save({ smbUsers: next });
      recordAudit(req, 'admin.smb.credentials.update', 'smb_user', value.username);
      res.set('Cache-Control', 'no-store').json({ ok: true, smb: smb.status({ db, activeRoot: ACTIVE }) });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not save the SMB credential' });
    }
  });

  app.post(['/api/admin/smb/users/:username/password', '/api/v1/admin/smb/users/:username/password'], admin, (req, res) => {
    try {
      const username = String(req.params.username || '').trim();
      if (!smb.SMB_USERNAME_RE.test(username)) {
        return res.status(400).json({ error: 'Invalid username', code: 'INVALID_USERNAME' });
      }
      const cfg = smb.settings();
      const configured = (cfg.users || []).find(user => user && user.username === username);
      if (!configured) {
        return res.status(404).json({ error: `${username} is not a configured SMB user`, code: 'SMB_USER_NOT_CONFIGURED' });
      }
      const row = db.prepare('SELECT id FROM users WHERE username=? AND enabled=1').get(username);
      if (!row) {
        return res.status(404).json({ error: 'No such enabled DumpBox account', code: 'NO_SUCH_ACCOUNT' });
      }
      const body = req.body || {};
      const password = String(body.password || '');
      if (password.length < 8 || password.length > 200) {
        return res.status(400).json({ error: 'SMB password must be between 8 and 200 characters', code: 'INVALID_PASSWORD' });
      }
      if (!provisioner.allowHostOps) {
        return res.status(409).json({ error: 'Host SMB provisioning is disabled (set DUMPBOX_ALLOW_HOST_SMB=1).', code: 'HOST_SMB_DISABLED' });
      }
      const acct = smbEnable.accountCheck([username])[0];
      const unixUsername = (acct && acct.unixUsername) || username;
      const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
      if (currentPassword && !provisioner.verifyAuth(unixUsername, currentPassword)) {
        return res.status(400).json({ error: 'The current SMB password is incorrect.', code: 'INVALID_CURRENT_PASSWORD' });
      }
      const result = provisioner.changePassword(unixUsername, password);
      if (!result.ok) {
        recordAudit(req, 'admin.smb.password.change', 'smb_user', username, 'failed');
        return res.status(409).json({ error: result.detail, code: 'SMB_PASSWORD_CHANGE_FAILED' });
      }
      const oldRejected = currentPassword ? !provisioner.verifyAuth(unixUsername, currentPassword) : null;
      recordAudit(req, 'admin.smb.password.change', 'smb_user', username, result.verified ? 'success' : (oldRejected === false ? 'warning' : 'unverified'));
      const payload = { ok: true, state: result.state, verified: result.verified === true, username };
      if (result.verified !== true) payload.warning = result.detail;
      if (oldRejected === false) payload.warning = 'The new password works, but the previous password still authenticates — check the Samba passdb.';
      res.set('Cache-Control', 'no-store').json(payload);
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not change the SMB password' });
    }
  });

  app.delete(['/api/admin/smb/users/:username', '/api/v1/admin/smb/users/:username'], admin, (req, res) => {
    try {
      const username = String(req.params.username || '').trim();
      if (!smb.SMB_USERNAME_RE.test(username)) return res.status(400).json({ error: 'Invalid username' });
      const settings = require('./server-settings');
      const current = settings.get().smbUsers || [];
      settings.save({ smbUsers: current.filter(user => user.username !== username) });
      smb.queueSmbRevocation(db, username, 'revoked by administrator');
      recordAudit(req, 'admin.smb.credentials.remove', 'smb_user', username);
      res.set('Cache-Control', 'no-store').json({ ok: true, smb: smb.status({ db, activeRoot: ACTIVE }) });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not remove the SMB credential' });
    }
  });

  // ---- One-click enable / disable (host orchestration with approval) ----

  app.get(['/api/admin/smb/enable-plan', '/api/v1/admin/smb/enable-plan'], admin, (req, res) => {
    try {
      const det = smbEnable.detect();
      const cfg = smb.settings();
      const usernames = cfg.users.filter(user => typeof user.username === 'string').map(user => user.username);
      const accounts = smbEnable.accountCheck(usernames);
      const passdb = smbEnable.probePassdb();
      const plan = smbEnable.buildPlan(det, {
        usernames,
        unixMap: new Map(accounts.map(a => [a.unixUsername || a.username, a.exists && a.uid !== 0])),
      });
      const bind = require('./smb-config').resolveTrustedBinding(cfg.interfaces, det.networks.hostInterfaces);
      const enableState = smbEnable.readJournal();
      const status = smbEnable.summarizeStatus({
        enabled: cfg.enabled,
        det,
        enableState,
        accountPrerequisites: accounts,
        passdb,
      });
      res.set('Cache-Control', 'no-store').json({ ok: true, plan, enableState, bind, passdb, status, detect: {
        os: det.os,
        smbSoftware: { installed: det.smbSoftware.installed, version: det.smbSoftware.version },
        service: det.service,
        config: det.config,
        elevation: { methods: det.elevation.methods, euid: det.elevation.euid },
        networks: smbEnable.networkSummary(det),
        accounts,
      } });
    } catch (error) {
      res.status(error.status || 500).json({ error: `Could not probe the SMB host state: ${error.message}` });
    }
  });

  app.get(['/api/admin/smb/enable-status', '/api/v1/admin/smb/enable-status'], admin, (req, res) => {
    try {
      const det = smbEnable.detect();
      const plan = smbEnable.buildPlan(det);
      res.set('Cache-Control', 'no-store').json({
        ok: true,
        plan,
        lastAttempt: smbEnable.getLastEnableAttempt() || null,
        journal: smbEnable.readJournal(),
        detect: {
          os: det.os,
          smbSoftware: { installed: det.smbSoftware.installed, version: det.smbSoftware.version },
          service: det.service,
          helper: det.helper,
          elevation: { methods: det.elevation.methods, euid: det.elevation.euid },
        },
      });
    } catch (error) {
      res.status(error.status || 500).json({ error: `Could not read SMB enable status: ${error.message}` });
    }
  });

  app.put(['/api/admin/smb/onboarding', '/api/v1/admin/smb/onboarding'], admin, (req, res) => {
    try {
      const completed = req.body && req.body.completed;
      if (typeof completed !== 'boolean') {
        return res.status(400).json({ error: 'completed must be a boolean', code: 'INVALID_ONBOARDING_STATE' });
      }
      const serverSettings = require('./server-settings');
      serverSettings.save({ smbOnboardingCompleted: completed });
      safeAudit(req, 'admin.smb.onboarding', 'smb', completed ? 'mark-complete' : 'reopen', 'success');
      res.set('Cache-Control', 'no-store').json({ ok: true, completed });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not update SMB onboarding state' });
    }
  });

  app.post(['/api/admin/smb/enable', '/api/v1/admin/smb/enable'], admin, (req, res) => {
    try {
      const sudoMethod = String((req.body && req.body.sudoMethod) || '').trim();
      const installDeps = req.body && req.body.installDeps === true;
      if (!['direct', 'pkexec', 'sudo'].includes(sudoMethod)) {
        return res.status(400).json({ error: 'sudoMethod must be one of: direct, pkexec, sudo', code: 'INVALID_SUDO_METHOD' });
      }
      const det = smbEnable.detect();
      const cfg = smb.settings();
      const plan = smbEnable.buildPlan(det);
      const installMissing = plan.steps.some(s => s.id === 'install-deps' && !s.satisfied && !s.supported);
      if (installMissing) {
        return res.status(409).json({ error: 'Samba is not installed and no supported package manager was detected; install it manually first.', code: 'SMB_INSTALL_UNSUPPORTED' });
      }
      // Trusted-network gate: refuse loopback-only / public / unmatched bindings.
      const bindingResolved = require('./smb-config').resolveTrustedBinding(cfg.interfaces, det.networks.hostInterfaces);
      if (!bindingResolved.ok) {
        return res.status(409).json({ error: bindingResolved.error, code: 'NETWORK_NOT_TRUSTED', warnings: bindingResolved.warnings });
      }
      const shares = smb.smbSharesForUsers(db, ACTIVE);
      const run = resolveRunUser(db, ACTIVE);
      if (!run.ok) {
        return res.status(409).json({ error: run.error, code: 'SMB_RUN_USER_UNRESOLVED' });
      }
      const built = smb.buildConfText(db, ACTIVE, {
        interfaces: bindingResolved.binding,
        shareName: cfg.shareName,
        serverString: cfg.description || 'DumpBox',
        runUser: run.username,
      });
      if (built.error) return res.status(400).json({ error: built.error });
      const merged = smbEnable.validateMergedConfig({
        mainPath: smbEnable.HOST_SMB_MAIN_CONF,
        confPath: smbEnable.HOST_SMB_CONF,
        confText: built.text,
      });
      if (!merged.ok) {
        return res.status(409).json({ error: `The generated configuration failed validation: ${merged.error}`, code: 'CONFIG_VALIDATION_FAILED' });
      }
      const result = smbEnable.apply({ det, installDeps, sudoMethod, confText: built.text, binding: bindingResolved.binding });
      safeAudit(req, 'admin.smb.enable', 'smb', 'enable', result.ok ? 'success' : 'failed');
      if (!result.ok) {
        return res.status(409).json({ error: result.error || 'Enabling SMB on the host failed', code: 'HOST_SMB_ENABLE_FAILED', stage: result.stage, out: result.out });
      }
      res.set('Cache-Control', 'no-store').json({ ok: true, out: result.out, stage: 'done', packagesInstalled: result.packagesInstalled === true, enableState: smbEnable.readJournal(), warnings: bindingResolved.warnings });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not enable SMB on the host' });
    }
  });

  app.post(['/api/admin/smb/disable', '/api/v1/admin/smb/disable'], admin, (req, res) => {
    try {
      const confirmed = req.body && req.body.confirm === true;
      const result = smbEnable.revert({ confirm: confirmed, det: smbEnable.detect() });
      safeAudit(req, 'admin.smb.disable', 'smb', 'disable', result.ok ? 'success' : 'failed');
      if (!result.ok) {
        return res.status(409).json({ error: result.error || 'Disabling SMB host changes failed', code: 'HOST_SMB_DISABLE_FAILED' });
      }
      res.set('Cache-Control', 'no-store').json({ ok: true, ...result });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not disable SMB host changes' });
    }
  });

  app.get(['/api/admin/smb/conf-preview', '/api/v1/admin/smb/conf-preview'], admin, (req, res) => {
    try {
      const cfg = smb.settings();
      const run = resolveRunUser(db, ACTIVE);
      if (!run.ok) {
        return res.status(409).json({ error: run.error, code: 'SMB_RUN_USER_UNRESOLVED' });
      }
      const built = smb.buildConfText(db, ACTIVE, {
        interfaces: cfg.interfaces,
        shareName: cfg.shareName,
        serverString: cfg.description || 'DumpBox NAS',
        runUser: run.username,
      });
      if (built.error) return res.status(400).json({ error: built.error });
      res.set('Cache-Control', 'no-store').json({ ok: true, text: built.text, skipped: built.skipped });
    } catch (error) {
      res.status(error.status || 500).json({ error: 'Could not generate the SMB configuration preview' });
    }
  });
};
