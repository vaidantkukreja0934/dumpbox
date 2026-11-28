'use strict';

const redact = line => String(line)
  .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/ig, '$1[REDACTED]')
  .replace(/((?:password|passwd|token|secret|cookie|session)[\w-]*\s*[:=]\s*)[^\s,;]+/ig, '$1[REDACTED]')
  .slice(0, 1200);

function createAdminRuntimeHandlers({ hostPort = null, audit = null } = {}) {
  hostPort ||= require('./host-adapter').getHostPort();
  const selectedAdapter = hostPort?.id || 'linux-generic';
  const configuredUnit = String(process.env.DUMPBOX_SYSTEMD_UNIT || 'dumpbox.service').trim();
  const record = (req, action, result) => {
    if (typeof audit?.record !== 'function') {
      throw Object.assign(new Error('Host service audit is unavailable'), { code: 'AUDIT_UNAVAILABLE' });
    }
    try { audit.record(req, { action, targetType: 'host-service', targetId: configuredUnit, result }); }
    catch (error) {
      throw Object.assign(new Error('Host service audit is unavailable'), { code: 'AUDIT_UNAVAILABLE', cause: error });
    }
  };

  async function runtime() {
    const proc = {
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString()
    };
    const base = { adapter: selectedAdapter, unit: configuredUnit, process: proc };
    if (!hostPort.service.supported) {
      return { ...base, supported: false, canControl: false, mode: 'external', reason: 'Service control is managed by the host environment.' };
    }
    try {
      const state = await hostPort.service.status();
      const installed = state.loadState === 'loaded';
      const active = installed && state.activeState === 'active';
      const mode = !installed ? 'uninstalled' : active ? 'managed-running' : 'managed-stopped';
      return { ...base, ...state, mode, installed, managed: installed, managedActive: active,
        supported: true, managerAvailable: true, canControl: installed,
        ...(!installed ? { reason: 'The configured DumpBox systemd service unit is not installed.' } : {}) };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { ...base, supported: true, managerAvailable: false, canControl: false, mode: 'unavailable',
          installed: false, managed: false, managedActive: false, activeState: 'unknown',
          reason: 'systemd is not installed on this host.' };
      }
      return { ...base, supported: true, managerAvailable: false, canControl: false, mode: 'manager-unavailable',
        installed: false, managed: false, managedActive: false, activeState: 'unknown',
        reason: 'The systemd manager could not be contacted from this installation. Set XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS, or use DUMPBOX_SYSTEMD_SCOPE=system.' };
    }
  }

  async function logs(req) {
    const parsed = Number.parseInt(req.query?.lines, 10);
    const lines = Number.isFinite(parsed) ? Math.max(20, Math.min(200, parsed)) : 100;
    if (!hostPort.service.supported) return { supported: false, adapter: selectedAdapter, unit: configuredUnit, lines: [], reason: 'Host log retrieval is not implemented for this adapter.' };
    try {
      const output = await hostPort.service.logs(lines);
      record(req, 'admin.host.service.logs', 'success');
      return { supported: true, adapter: selectedAdapter, unit: configuredUnit, lines: output.map(redact).slice(-lines) };
    } catch (error) {
      if (error.code === 'AUDIT_UNAVAILABLE') {
        return { supported: false, adapter: selectedAdapter, unit: configuredUnit, lines: [], reason: 'Logs are unavailable because the access audit could not be saved.' };
      }
      try { record(req, 'admin.host.service.logs', 'failure'); } catch {}
      return { supported: false, unit: configuredUnit, lines: [], reason: error.code === 'ENOENT' ? 'The system journal is unavailable.' : 'Logs are unavailable. Check the service manager and journal permissions.' };
    }
  }

  async function control(req, action) {
    if (req.body?.confirm !== true) return { status: 400, error: { code: 'CONFIRMATION_REQUIRED', message: `Confirm the ${action} action first.` } };
    try { record(req, `admin.host.service.${action}.requested`, 'success'); }
    catch { return { status: 503, error: { code: 'AUDIT_UNAVAILABLE', message: 'The service action was not started because its audit record could not be saved.' } }; }
    if (!hostPort.service.supported) {
      try { record(req, `admin.host.service.${action}`, 'unsupported'); }
      catch { return { status: 503, error: { code: 'AUDIT_UNAVAILABLE', message: 'The unsupported service action could not be audited.' } }; }
      return { status: 501, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'Service control is managed by the host environment.' } };
    }
    try {
      const result = await hostPort.service.enqueue(action);
      record(req, `admin.host.service.${action}`, 'success');
      if (result.alreadyActive) return { status: 200, data: { ok: true, alreadyActive: true } };
      return { status: 202, data: { ok: true, ...result } };
    } catch (error) {
      try { record(req, `admin.host.service.${action}`, 'failure'); }
      catch { return { status: 503, error: { code: 'AUDIT_UNAVAILABLE', message: 'The service action outcome could not be recorded.' } }; }
      if (error.code === 'AUDIT_UNAVAILABLE') return { status: 503, error: { code: 'AUDIT_UNAVAILABLE', message: 'The service action outcome could not be recorded.' } };
      if (error.code === 'SERVICE_NOT_INSTALLED') return { status: 503, error: { code: 'SERVICE_NOT_INSTALLED', message: 'The configured DumpBox systemd service is not installed.' } };
      if (error.code === 'SERVICE_NOT_ACTIVE') return { status: 409, error: { code: 'SERVICE_NOT_ACTIVE', message: 'DumpBox is not currently running.' } };
      if (error.code === 'INVALID_SERVICE_UNIT') return { status: 400, error: { code: 'INVALID_SERVICE_UNIT', message: 'Configured DumpBox service unit name is invalid.' } };
      return { status: 503, error: { code: 'SERVICE_CONTROL_FAILED', message: `Could not ${action} DumpBox through systemd.` } };
    }
  }
  return Object.freeze({ runtime, logs, control, record });
}

function mountAdminRuntimeV1({ app, admin, hostPort = null, audit = null }) {
  const handlers = createAdminRuntimeHandlers({ hostPort, audit });
  app.get('/api/v1/admin/runtime', admin, async (req, res) => {
    const data = await handlers.runtime();
    try { handlers.record(req, 'admin.host.service.status', 'success'); }
    catch { return res.status(503).set('Cache-Control', 'no-store').json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Runtime status is unavailable because its access audit could not be saved.' } }); }
    res.set('Cache-Control', 'no-store').json({ data });
  });
  app.get('/api/v1/admin/runtime/logs', admin, async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ data: await handlers.logs(req) });
  });
  for (const action of ['start', 'stop']) {
    app.post(`/api/v1/admin/server/${action}`, admin, async (req, res) => {
      const result = await handlers.control(req, action);
      res.status(result.status);
      if (result.error) return res.json({ error: result.error });
      return res.json({ data: result.data });
    });
  }
}

module.exports = function adminRuntimeDomain({ app, admin, hostPort = null, audit = null }) {
  const handlers = createAdminRuntimeHandlers({ hostPort, audit });
  app.get('/api/admin/runtime', admin, async (req, res) => {
    const data = await handlers.runtime();
    try { handlers.record(req, 'admin.host.service.status', 'success'); }
    catch { return res.status(503).set('Cache-Control', 'no-store').json({ error: 'Runtime status is unavailable because its access audit could not be saved.' }); }
    res.set('Cache-Control', 'no-store').json(data);
  });
  app.get('/api/admin/runtime/logs', admin, async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await handlers.logs(req));
  });
  for (const action of ['start', 'stop']) {
    app.post(`/api/admin/server/${action}`, admin, async (req, res) => {
      const result = await handlers.control(req, action);
      res.status(result.status);
      if (result.error) {
        if (result.status === 501) return res.json({ error: result.error });
        return res.json({ error: 'Control action failed' });
      }
      return res.json(result.data);
    });
  }
};

module.exports.mountAdminRuntimeV1 = mountAdminRuntimeV1;
module.exports.createAdminRuntimeHandlers = createAdminRuntimeHandlers;
