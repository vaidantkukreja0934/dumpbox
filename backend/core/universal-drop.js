'use strict';

/**
 * Authenticated owner API for Universal Drop.
 *
 * Public senders never reach this domain: it lives on the normal application
 * listener and requires a DumpBox session. The isolated receiver process
 * (backend/universal-drop-receiver.js) is what a tunnel may expose.
 */

const { ROOT, ACTIVE } = require('./storage');
const { createUniversalDropService } = require('./universal-drop-service');
const { getSessionSecret } = require('./auth');
const { tunnelProvider } = require('./universal-drop-tunnel');
const settings = require('./server-settings');

const GB = 1024 ** 3;

module.exports = function universalDropDomain({ app, db, auth, audit }) {
  const service = createUniversalDropService({ db, activeRoot: ACTIVE, secret: getSessionSecret() });
  const userIdOf = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);

  const configured = () => {
    const value = settings.get();
    const base = typeof value.universalDropPublicBaseUrl === 'string' ? value.universalDropPublicBaseUrl.replace(/\/+$/, '') : null;
    return {
      enabled: !!value.universalDropEnabled,
      base,
      tunnel: tunnelProvider(value.universalDropTunnel),
      maxFileBytes: Math.round(Number(value.universalDropMaxFileGb || 2) * GB),
      maxTotalBytes: Math.round(Number(value.universalDropMaxTotalGb || 10) * GB)
    };
  };

  const linkFor = (base, token) => (base && token ? `${base}/u/${token}` : null);

  const storageFor = userId => {
    const row = db.prepare(`SELECT u.quota_bytes,
      COALESCE(SUM(CASE WHEN f.trashed_at IS NULL THEN f.size ELSE 0 END),0) AS used,
      COALESCE((SELECT SUM(p.size) FROM storage_provider_usage p WHERE p.user_id=u.id),0) AS provider
      FROM users u LEFT JOIN files f ON f.user_id=u.id WHERE u.id=? GROUP BY u.id`).get(userId);
    if (!row) return { usedBytes: 0, quotaBytes: 0 };
    return { usedBytes: Number(row.used) + Number(row.provider), quotaBytes: Number(row.quota_bytes) };
  };

  let tunnelProbe = { state: 'unconfigured', checkedAt: null };
  let tunnelProbeAt = 0;

  async function probeTunnel(base) {
    if (!base) { tunnelProbe = { state: 'unconfigured', checkedAt: new Date().toISOString() }; return tunnelProbe; }
    if (Date.now() - tunnelProbeAt < 20_000) return tunnelProbe;
    tunnelProbeAt = Date.now();
    try {
      const response = await fetch(`${base}/u/health`, { signal: AbortSignal.timeout(4000), redirect: 'error', headers: { 'Cache-Control': 'no-store' } });
      const body = await response.json().catch(() => ({}));
      tunnelProbe = { state: response.ok && body.ok === true ? 'online' : 'offline', checkedAt: new Date().toISOString() };
    } catch {
      tunnelProbe = { state: 'offline', checkedAt: new Date().toISOString() };
    }
    return tunnelProbe;
  }

  const sendError = (res, error, fallback) => {
    const status = error.status || 500;
    if (status >= 500) console.error('[DumpBox Universal Drop]', error.message);
    res.status(status).json({ error: status < 500 ? error.message : fallback, ...(error.code ? { code: error.code } : {}) });
  };

  app.get('/api/universal-drop', auth, async (req, res) => {
    const userId = userIdOf(req);
    try {
      const config = configured();
      const sessions = service.listSessions(userId, { limit: 50 }).map(session => ({
        ...session, link: linkFor(config.base, session.token)
      }));
      const tunnel = config.enabled ? await probeTunnel(config.base) : { state: 'disabled', checkedAt: null };
      res.set('Cache-Control', 'private, no-store').json({
        enabled: config.enabled,
        publicBaseUrl: config.base,
        publicConfigured: !!(config.enabled && config.base),
        tunnel: { ...config.tunnel, status: tunnel },
        limits: { maxFileBytes: config.maxFileBytes, maxTotalBytes: config.maxTotalBytes },
        storage: storageFor(userId),
        receiverPath: '/u/',
        sessions
      });
    } catch (error) {
      sendError(res, error, 'Could not load Universal Drop');
    }
  });

  app.post('/api/universal-drop/sessions', auth, (req, res) => {
    const userId = userIdOf(req);
    try {
      const config = configured();
      if (!config.enabled) return res.status(403).json({ error: 'Universal Drop is disabled by the administrator', code: 'UNIVERSAL_DROP_DISABLED' });
      const body = req.body || {};
      const requestedFile = body.maxFileGb == null ? config.maxFileBytes / GB : Number(body.maxFileGb);
      const requestedTotal = body.maxTotalGb == null ? config.maxTotalBytes / GB : Number(body.maxTotalGb);
      const fileBytes = Math.round(requestedFile * GB);
      const totalBytes = Math.round(requestedTotal * GB);
      if (!Number.isFinite(requestedFile) || !Number.isFinite(requestedTotal) || fileBytes < 1 || totalBytes < fileBytes) {
        return res.status(400).json({ error: 'Total transfer size must be at least the per-file limit' });
      }
      if (fileBytes > config.maxFileBytes || totalBytes > config.maxTotalBytes) {
        return res.status(400).json({ error: 'Requested limits exceed the administrator maximum' });
      }
      const created = service.createSession({
        userId,
        label: body.label,
        expiresInHours: body.expiresInHours ?? 24,
        allowMultiple: body.allowMultiple !== false,
        maxFileBytes: fileBytes,
        maxTotalBytes: totalBytes
      });
      if (typeof audit?.record === 'function') {
        try { audit.record(req, { action: 'universal_drop.create', targetType: 'universal_drop_session', targetId: created.session.id, result: 'success', actorUserId: userId }); }
        catch (error) { console.error('[DumpBox Universal Drop] Create audit could not be recorded:', error.message); }
      }
      res.status(201).json({
        session: { ...created.session, link: linkFor(config.base, created.token) },
        publicConfigured: !!(config.enabled && config.base)
      });
    } catch (error) {
      sendError(res, error, 'Could not create receiving session');
    }
  });

  app.get('/api/universal-drop/sessions/:id', auth, (req, res) => {
    try {
      const detail = service.getSession(userIdOf(req), req.params.id);
      if (!detail) return res.status(404).json({ error: 'Receiving session not found' });
      const config = configured();
      res.set('Cache-Control', 'private, no-store').json({
        ...detail, session: { ...detail.session, link: linkFor(config.base, detail.session.token) }
      });
    } catch (error) {
      sendError(res, error, 'Could not load receiving session');
    }
  });

  app.delete('/api/universal-drop/sessions/:id', auth, (req, res) => {
    const userId = userIdOf(req);
    try {
      const result = service.revokeSession({ userId, sessionId: req.params.id });
      if (typeof audit?.record === 'function') {
        try { audit.record(req, { action: 'universal_drop.revoke', targetType: 'universal_drop_session', targetId: Number(req.params.id), result: 'success', actorUserId: userId }); }
        catch (error) { console.error('[DumpBox Universal Drop] Revoke audit could not be recorded:', error.message); }
      }
      res.json({ ok: true, ...result });
    } catch (error) {
      sendError(res, error, 'Could not revoke receiving session');
    }
  });

  app.post('/api/universal-drop/sessions/:id/reject-all', auth, (req, res) => {
    try {
      res.json(service.rejectAll({ userId: userIdOf(req), sessionId: req.params.id }));
    } catch (error) {
      sendError(res, error, 'Could not reject incoming files');
    }
  });

  app.post('/api/universal-drop/sessions/:id/files/:fileId/accept', auth, (req, res) => {
    const userId = userIdOf(req);
    try {
      const result = service.acceptFile({ userId, sessionId: req.params.id, fileId: req.params.fileId, folder: req.body?.folder || '@dump', audit, req });
      res.json(result);
    } catch (error) {
      sendError(res, error, 'Could not accept incoming file');
    }
  });

  app.post('/api/universal-drop/sessions/:id/files/:fileId/reject', auth, (req, res) => {
    try {
      res.json(service.rejectFile({ userId: userIdOf(req), sessionId: req.params.id, fileId: req.params.fileId }));
    } catch (error) {
      sendError(res, error, 'Could not reject incoming file');
    }
  });

  app.delete('/api/universal-drop/sessions/:id/files/:fileId', auth, (req, res) => {
    try {
      res.json(service.rejectFile({ userId: userIdOf(req), sessionId: req.params.id, fileId: req.params.fileId }));
    } catch (error) {
      sendError(res, error, 'Could not delete incoming file');
    }
  });

  return { service, storageRoot: ACTIVE, root: ROOT };
};
