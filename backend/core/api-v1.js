'use strict';

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const archiver = require('archiver');
const { deleteUser: deleteAdminUser } = require('./user-admin-service');
const { accountPasswordError } = require('./password-policy');

function safeJsonArray(value) {
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; }
  catch { return []; }
}

function parseLimit(value, fallback = 50) {
  if (value === undefined) return fallback;
  if (!/^[0-9]+$/.test(String(value))) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 200 ? limit : null;
}

function parsePositiveId(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function parseFileCursor(value) {
  if (!value) return null;
  try {
    const encoded = String(value);
    const raw = Buffer.from(encoded, 'base64url').toString('utf8');
    const id = Number(raw);
    if (Buffer.from(raw).toString('base64url') !== encoded || String(id) !== raw || !Number.isSafeInteger(id) || id < 1) return NaN;
    return id;
  } catch { return NaN; }
}

function parseSearchCursor(value) {
  if (!value) return null;
  try {
    const raw = Buffer.from(String(value), 'base64url').toString('utf8');
    const cursor = JSON.parse(raw);
    if (!cursor || Buffer.from(raw).toString('base64url') !== String(value) || typeof cursor.name !== 'string' || !['file', 'folder'].includes(cursor.kind) ||
        !Number.isSafeInteger(cursor.id) || cursor.id < 1) return NaN;
    return cursor;
  } catch { return NaN; }
}

function encodeCursor(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }

function safeArchiveEntryName(value) {
  const parts = String(value || '').replace(/\\/g, '/').split('/').filter(part =>
    part && part !== '.' && part !== '..' && !/^[A-Za-z]:$/.test(part) && !/[\x00-\x1f\x7f]/.test(part));
  return parts.join('/') || 'file';
}

const NOTE_V1_ROUTE_MAP = Object.freeze([
  { methods: ['GET', 'HEAD', 'POST'], path: /^\/api\/v1\/notes$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/v1\/notes\/(?:meta|templates|titles|resolve)$/ },
  { methods: ['POST'], path: /^\/api\/v1\/notes\/(?:daily|trash\/empty)$/ },
  { methods: ['GET', 'HEAD', 'PUT', 'DELETE'], path: /^\/api\/v1\/notes\/\d+$/ },
  { methods: ['POST'], path: /^\/api\/v1\/notes\/\d+\/(?:restore|pin|favorite|archive|move|duplicate|share|upload)$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/v1\/notes\/\d+\/(?:backlinks|versions|shares|attachments|export)$/ },
  { methods: ['GET', 'HEAD'], path: /^\/api\/v1\/notes\/\d+\/versions\/\d+$/ },
  { methods: ['POST'], path: /^\/api\/v1\/notes\/\d+\/versions\/\d+\/restore$/ },
  { methods: ['PUT'], path: /^\/api\/v1\/notes\/\d+\/tags$/ },
  { methods: ['GET', 'HEAD', 'POST'], path: /^\/api\/v1\/notebooks$/ },
  { methods: ['PATCH', 'DELETE'], path: /^\/api\/v1\/notebooks\/\d+$/ },
  { methods: ['GET', 'HEAD', 'POST'], path: /^\/api\/v1\/note-tags$/ },
  { methods: ['PATCH', 'DELETE'], path: /^\/api\/v1\/note-tags\/\d+$/ },
  { methods: ['POST'], path: /^\/api\/v1\/note-templates$/ },
  { methods: ['DELETE'], path: /^\/api\/v1\/note-templates\/\d+$/ },
  { methods: ['PATCH', 'DELETE'], path: /^\/api\/v1\/note-shares\/[A-Za-z0-9_-]{1,100}$/ },
  { methods: ['POST'], path: /^\/api\/v1\/notes\/\d+\/attachments$/ },
  { methods: ['DELETE'], path: /^\/api\/v1\/notes\/\d+\/attachments\/\d+$/ },
]);

function supportsNoteV1Route(method, pathname) {
  const normalized = String(method || '').toUpperCase();
  return NOTE_V1_ROUTE_MAP.some(route => route.methods.includes(normalized) && route.path.test(pathname));
}

function createShareToken(db) {
  let token;
  do { token = crypto.randomBytes(32).toString('base64url'); }
  while (db.prepare('SELECT 1 FROM shares WHERE token=? UNION ALL SELECT 1 FROM folder_shares WHERE token=? UNION ALL SELECT 1 FROM share_bundles WHERE token=? LIMIT 1').get(token, token, token));
  return token;
}

module.exports = function apiV1({ app, db, auth, admin, audit, queue, bcrypt, passwordThrottle, authThrottle, upload, ACTIVE, TRASH, hostPort,
  cleanFolderPath, DUMP_FOLDER, uniqueStoredName, broadcast, VERSION, maxUploadBytes, roomThrottle, folderLifecycle }) {
  const managedFiles = require('./managed-file-store').createManagedFileStore({ activeRoot: ACTIVE, trashRoot: TRASH });
  const { sendManagedFile, activeContentCspForMime } = require('./managed-file-http');
  const fileLifecycle = require('./file-lifecycle').createFileLifecycle({ db, managedFiles, activeRoot: ACTIVE, trashRoot: TRASH, audit, dumpFolder: DUMP_FOLDER, onMutation: () => { if (typeof app.locals?.requestSmbSync === 'function') app.locals.requestSmbSync(); else app.locals?.smbView?.sync?.().catch(() => {}); }, onPermanentDelete: items => app.locals?.smbView?.notePermanentDeletes?.(items), onTrashStart: items => app.locals?.smbView?.tombstones?.(items), onTrashed: id => app.locals?.smbView?.forgetRow?.(id) });
  const { createFolder } = require('./folder-service');
  const fileMetadata = require('./file-metadata-service').createFileMetadataService({ db, cleanFolderPath, audit, managedFiles });
  const vr = require('./virtual-roots');
  const uploadRequestService = require('./upload-request-service').createUploadRequestService({ db, bcrypt, audit });
  const resumableUploadModule = require('./resumable-uploads');
  const resumableUploadService = resumableUploadModule.createResumableUploadService({ db,
    stagingRoot: path.join(require('./server-settings').DATA, 'upload-sessions'), activeRoot: ACTIVE,
    cleanFolderPath, dumpFolder: DUMP_FOLDER, uniqueStoredName, audit, maxUploadBytes });
  const featureSettingsJournal = require('./settings-audit-journal').createSettingsAuditJournal({
    db, dataDir: require('./server-settings').DATA, settings: require('./server-settings')
  });
  const featureSettingsUpdater = require('./feature-settings-update').createFeatureSettingsUpdater({
    db, audit, settings: require('./server-settings'), journal: featureSettingsJournal
  });
  const recordRequiredAudit = (req, event) => {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { return audit.record(req, event); }
    catch (error) { throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause: error }); }
  };
  const recordFileRead = (req, action, id) => {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { return audit.record(req, { action, targetType: 'file', targetId: String(id), result: 'success' }); }
    catch (error) { throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause: error }); }
  };

  const auditAdminUserMutation = (req, action, id) => {
    return recordRequiredAudit(req, { action, targetType: 'user', targetId: id, result: 'success' });
  };
  const auditAccountMutation = (req, action, targetType, targetId) => {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { return audit.record(req, { action, targetType, targetId, result: 'success' }); }
    catch (error) { throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause: error }); }
  };
  const { commitUploadedFiles } = require('./file-upload');
  const { createUploadQuotaMiddleware, reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation, assertUserQuota } = require('./quota');
  const reserveUpload = createUploadQuotaMiddleware(db, {
    userId: req => req.authPrincipal?.user?.id ?? req.session?.user?.id,
    operation: 'api-v1-upload', maxBodyBytes: Number(maxUploadBytes) * 100 + 1024 * 1024,
    errorBody: (status, message) => ({ error: { code: status === 413 ? 'QUOTA_EXCEEDED' : 'INVALID_UPLOAD', message } })
  });
  const parseUploadArray = (req, res, next) => upload.array('files', 100)(req, res, error => {
    if (!error) return next();
    const tooLarge = error.code === 'LIMIT_FILE_SIZE' || error.code === 'LIMIT_FILE_COUNT';
    res.status(tooLarge ? 413 : 400).json({ error: { code: tooLarge ? 'UPLOAD_TOO_LARGE' : 'INVALID_UPLOAD',
      message: tooLarge ? 'Upload request exceeds the configured limit' : 'Invalid upload request' } });
  });
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/v1')) return next();
    res.set({ 'X-DumpBox-API-Version': '1', 'Cache-Control': 'private, no-store' });
    next();
  });
  // Register native upload routes after the common v1 response headers.
  resumableUploadModule.mountResumableUploadRoutes({ app, auth, service: resumableUploadService });

  app.get('/api/v1/meta', (_req, res) => {
    const settings = require('./server-settings').get();
    const { DEVICE_SCOPES } = require('./device-scopes');
    res.json({
      product: 'DumpBox', apiVersion: '1.0.0', serverVersion: VERSION, minClientVersion: '1.0.0',
      capabilities: {
        deviceTokens: true, browserSessionManagement: true, profileMutations: true,
        registration: !!settings.registrationEnabled,
        shareManagement: true, publicShareMetadata: true, webdav: !!settings.webdavEnabled,
        notes: true,
        persistentChangeEvents: true,
        dropRooms: !!settings.dropRoomsEnabled, localDropSignalling: !!settings.localDropEnabled,
        fileListing: true, fileMetadata: true, fileSearch: true, multipartUpload: true,
        resumableUploads: true,
        sync: false
      },
      limits: { maxUploadBytes, maxJsonBytes: 2 * 1024 * 1024, pageSizeDefault: 50, pageSizeMax: 200 },
      deviceScopes: DEVICE_SCOPES
    });
  });

  app.get('/api/v1/session', (req, res) => {
    const sendSession = () => {
      const user = req.authPrincipal?.user || req.session?.user || null;
      res.json({ authenticated: !!user, user: user ? { id: user.id, username: user.username, role: user.role } : null });
    };
    if (req.get('Authorization')) return auth(req, res, sendSession);
    sendSession();
  });

  app.post('/api/v1/auth/register', async (req, res) => {
    const settings = require('./server-settings').get();
    if (!settings.registrationEnabled) return res.status(403).json({ error: { code: 'REGISTRATION_DISABLED', message: 'Account registration is disabled by the administrator' } });
    if (!authThrottle) return res.status(503).json({ error: { code: 'REGISTRATION_UNAVAILABLE', message: 'Registration protection is unavailable' } });
    const identity = `registration:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
    const attempt = authThrottle?.consumeAttempt(identity);
    if (attempt?.blocked) {
      res.set('Retry-After', String(attempt.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many registration attempts' } });
    }
    const fail = (status, code, message) => {
      audit?.record(req, { action: 'auth.register', targetType: 'account', result: 'failure' });
      return res.status(status).json({ error: { code, message } });
    };
    const username = String(req.body?.username || '').trim();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return fail(400, 'INVALID_USERNAME', 'Username must be 3–32 characters and use letters, numbers, dot, dash or underscore');
    const passwordError = accountPasswordError(password);
    if (passwordError) return fail(400, 'INVALID_PASSWORD', `${passwordError}.`);
    let passwordHash;
    try { passwordHash = await bcrypt.hash(password, 12); }
    catch (error) {
      console.error('[DumpBox registration] Password hashing failed:', error.message);
      return res.status(503).json({ error: { code: 'REGISTRATION_UNAVAILABLE', message: 'Could not create an account' } });
    }
    try {
      const created = db.transaction(() => {
        if (!require('./server-settings').get().registrationEnabled) {
          throw Object.assign(new Error('Account registration is disabled by the administrator'), { code: 'REGISTRATION_DISABLED' });
        }
        const result = db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
          VALUES(?,?, 'USER',1,?,?)`).run(username, passwordHash, 50 * 1024 ** 3, new Date().toISOString());
        const user = db.prepare('SELECT id,username,role,enabled,quota_bytes,created_at FROM users WHERE id=?').get(Number(result.lastInsertRowid));
        recordRequiredAudit(req, { action: 'auth.register', targetType: 'user', targetId: user.id, result: 'success' });
        return user;
      }).immediate();
      return res.status(201).json({ data: { id: created.id, username: created.username, role: created.role,
        enabled: !!created.enabled, quotaBytes: Number(created.quota_bytes), createdAt: created.created_at } });
    } catch (error) {
      if (error.code === 'REGISTRATION_DISABLED') return res.status(403).json({ error: { code: error.code, message: error.message } });
      if (/SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/.test(error.code || '')) return fail(409, 'USERNAME_EXISTS', 'Username already exists');
      console.error('[DumpBox registration] Account creation failed:', error.message);
      return res.status(503).json({ error: { code: error.code === 'AUDIT_UNAVAILABLE' ? error.code : 'REGISTRATION_UNAVAILABLE', message: 'Could not create an account' } });
    }
  });

  app.post('/api/v1/auth/logout', (req, res) => {
    // Legacy /api/logout is idempotent for anonymous callers; keep v1 parity.
    if (!req.authPrincipal || req.authPrincipal.type !== 'session') {
      return res.json({ data: { loggedOut: true } });
    }
    const userId = Number(req.authPrincipal.user.id);
    const { removeSessionWithAudit } = require('./sessions');
    try {
      const removed = removeSessionWithAudit(db, req.sessionID, userId, req, {
        action: 'auth.logout', actorUserId: userId, targetType: 'user', targetId: userId, result: 'success'
      }, audit);
      if (!removed) return res.status(401).json({ error: { code: 'SESSION_NOT_ACTIVE', message: 'Session is no longer active' } });
    } catch (error) {
      console.error('[DumpBox v1 logout] Could not atomically record logout:', String(error.message || error).slice(0, 200));
      return res.status(503).json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Security audit is temporarily unavailable' } });
    }
    req.session.destroy(error => {
      if (error) console.error('[DumpBox v1 logout] Session-store cleanup failed after durable revocation:', String(error.message || error).slice(0, 200));
      res.clearCookie('connect.sid');
      res.json({ data: { loggedOut: true } });
    });
  });

  app.get('/api/v1/admin/settings/features', admin, (req, res) => {
    try {
      const settings = db.transaction(() => {
        const current = require('./server-settings').get();
        recordRequiredAudit(req, { action: 'admin.settings.features.read', targetType: 'settings', targetId: 'features', result: 'success' });
        return current;
      }).immediate();
      res.set('Cache-Control', 'no-store').json({ data: { features: {
        webdavEnabled: settings.webdavEnabled !== false,
        localDropEnabled: settings.localDropEnabled !== false,
        dropRoomsEnabled: settings.dropRoomsEnabled !== false,
        registrationEnabled: settings.registrationEnabled === true,
        trashRetentionDays: settings.trashRetentionDays,
        uploadMaxGb: Number(settings.uploadMaxGb || 20)
      } } });
    } catch (error) {
      console.error('[DumpBox v1 feature settings] Read failed:', String(error.message || error).slice(0, 200));
      res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: error.code === 'AUDIT_UNAVAILABLE' ? 'AUDIT_UNAVAILABLE' : 'FEATURE_SETTINGS_UNAVAILABLE',
        message: 'Could not load server feature settings'
      } });
    }
  });

  app.patch('/api/v1/admin/settings/features', admin, (req, res) => {
    const patch = {};
    for (const key of ['webdavEnabled', 'localDropEnabled', 'dropRoomsEnabled', 'registrationEnabled']) {
      if (req.body?.[key] !== undefined) {
        if (typeof req.body[key] !== 'boolean') return res.status(400).json({ error: { code: 'INVALID_SETTING', message: `${key} must be boolean` } });
        patch[key] = req.body[key];
      }
    }
    if (req.body?.uploadMaxGb !== undefined) {
      const value = Number(req.body.uploadMaxGb);
      if (!Number.isFinite(value) || value < 1 || value > 1024) return res.status(400).json({ error: { code: 'INVALID_SETTING', message: 'uploadMaxGb must be between 1 and 1024' } });
      patch.uploadMaxGb = value;
    }
    if (req.body?.trashRetentionDays !== undefined) {
      const value = Number(req.body.trashRetentionDays);
      if (!Number.isSafeInteger(value) || value < 0 || value > 3650) return res.status(400).json({ error: { code: 'INVALID_SETTING', message: 'trashRetentionDays must be an integer from 0 to 3650; 0 disables automatic cleanup' } });
      patch.trashRetentionDays = value;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: { code: 'EMPTY_SETTINGS', message: 'Choose a supported setting to update' } });
    try {
      const settings = featureSettingsUpdater.update(req, patch);
      res.set('Cache-Control', 'no-store').json({ data: { features: {
        webdavEnabled: settings.webdavEnabled !== false,
        localDropEnabled: settings.localDropEnabled !== false,
        dropRoomsEnabled: settings.dropRoomsEnabled !== false,
        registrationEnabled: settings.registrationEnabled === true,
        trashRetentionDays: settings.trashRetentionDays,
        uploadMaxGb: Number(settings.uploadMaxGb || 20)
      } } });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[DumpBox v1 feature settings] Update failed:', String(error.message || error).slice(0, 200));
      res.status(status).json({ error: { code: error.code || 'SETTINGS_SAVE_FAILED', message: status >= 500 ? 'Could not save server feature settings' : error.message } });
    }
  });

  app.get('/api/v1/users/me', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    const row = db.prepare(`SELECT id,username,avatar,role,enabled,quota_bytes,created_at,last_login
      FROM users WHERE id=? AND enabled=1`).get(userId);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    res.json({ data: { id: row.id, username: row.username, avatar: row.avatar || null,
      role: row.role, enabled: !!row.enabled, quotaBytes: Number(row.quota_bytes), createdAt: row.created_at,
      lastLoginAt: row.last_login } });
  });

  app.patch('/api/v1/users/me/username', auth, async (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Browser session required' } });
    const userId = Number(req.authPrincipal.user.id);
    const username = String(req.body?.username || '').trim();
    const password = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return res.status(400).json({ error: { code: 'INVALID_USERNAME', message: 'Username must be 3–32 characters and use letters, numbers, dot, dash or underscore' } });
    if (!password || password.length > 1024) return res.status(400).json({ error: { code: 'CURRENT_PASSWORD_REQUIRED', message: 'Current password is required' } });
    const user = db.prepare('SELECT id,password FROM users WHERE id=? AND enabled=1').get(userId);
    if (!user) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    const attempt = passwordThrottle?.check(`username-change:${userId}:${req.ip}`);
    if (attempt?.blocked) {
      res.set('Retry-After', String(attempt.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many password verification attempts' } });
    }
    if (!(await bcrypt.compare(password, user.password))) {
      if (attempt) passwordThrottle?.recordFailure(attempt.bucket);
      audit?.record(req, { action: 'account.username_change', result: 'failure' });
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' } });
    }
    passwordThrottle?.recordSuccess(attempt?.bucket);
    try {
      const changeUsername = db.transaction(() => {
        const current = db.prepare('SELECT password,enabled FROM users WHERE id=?').get(userId);
        if (!current || !current.enabled || current.password !== user.password) return 'account-changed';
        if (db.prepare('SELECT 1 FROM users WHERE username=? AND id<>?').get(username, userId)) return 'username-exists';
        if (db.prepare('UPDATE users SET username=? WHERE id=? AND enabled=1').run(username, userId).changes !== 1) return 'account-changed';
        auditAccountMutation(req, 'account.username_change', 'user', userId);
        return 'changed';
      });
      const result = changeUsername.immediate();
      if (result === 'username-exists') return res.status(409).json({ error: { code: 'USERNAME_EXISTS', message: 'Username already exists' } });
      if (result !== 'changed') return res.status(409).json({ error: { code: 'ACCOUNT_CHANGED', message: 'Account changed during this request' } });
    } catch (error) {
      if (/SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/.test(error.code || '')) return res.status(409).json({ error: { code: 'USERNAME_EXISTS', message: 'Username already exists' } });
      if (error.status) return res.status(error.status).json({ error: { code: error.code || 'USERNAME_UPDATE_FAILED', message: 'Could not update username' } });
      throw error;
    }
    req.session.user.username = username;
    res.json({ data: { username } });
  });

  app.post('/api/v1/users/me/password', auth, async (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Browser session required' } });
    const userId = Number(req.authPrincipal.user.id);
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const newPasswordError = accountPasswordError(newPassword);
    if (newPasswordError) return res.status(400).json({ error: { code: 'INVALID_PASSWORD', message: `New ${newPasswordError[0].toLowerCase()}${newPasswordError.slice(1)}.` } });
    if (newPassword === currentPassword) return res.status(400).json({ error: { code: 'PASSWORD_UNCHANGED', message: 'Choose a new password different from the current password' } });
    const user = db.prepare('SELECT id,password FROM users WHERE id=? AND enabled=1').get(userId);
    if (!user) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    const attempt = passwordThrottle?.check(`profile-password:${userId}:${req.ip}`);
    if (attempt?.blocked) {
      res.set('Retry-After', String(attempt.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many password verification attempts' } });
    }
    if (!currentPassword || !(await bcrypt.compare(currentPassword, user.password))) {
      if (attempt) passwordThrottle?.recordFailure(attempt.bucket);
      audit?.record(req, { action: 'account.password_change', result: 'failure' });
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' } });
    }
    passwordThrottle?.recordSuccess(attempt?.bucket);
    const nextHash = await bcrypt.hash(newPassword, 12);
    const { setPasswordAndRevokeOtherSessions } = require('./sessions');
    let update;
    try {
      update = setPasswordAndRevokeOtherSessions(db, {
        userId, expectedHash: user.password, nextHash, currentSid: req.sessionID,
        onChanged: ({ revoked }) => {
          auditAccountMutation(req, 'account.password_change', 'user', userId);
          if (revoked) auditAccountMutation(req, 'auth.sessions.revoke_password_change', 'session', String(revoked));
        }
      });
    } catch (error) {
      const status = error.status || 503;
      return res.status(status).json({ error: { code: error.code || 'PASSWORD_CHANGE_FAILED', message: 'Could not change password' } });
    }
    if (!update.changed) return res.status(409).json({ error: { code: 'PASSWORD_CHANGED', message: 'Password changed elsewhere; reload and try again' } });
    res.json({ data: { changed: true, revokedSessions: update.revoked } });
  });

  app.put('/api/v1/users/me/avatar', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id);
    const avatar = typeof req.body?.avatar === 'string' ? req.body.avatar : '';
    if (!avatar || avatar.length > 900000 || !/^data:image\/(png|jpeg|jpg|webp);base64,/.test(avatar)) {
      return res.status(400).json({ error: { code: 'INVALID_AVATAR', message: 'Avatar must be a supported image under the size limit' } });
    }
    try {
      db.transaction(() => {
        const changed = db.prepare('UPDATE users SET avatar=? WHERE id=? AND enabled=1').run(avatar, userId);
        if (changed.changes !== 1) throw Object.assign(new Error('Account not found'), { status: 404, code: 'NOT_FOUND' });
        auditAccountMutation(req, 'account.avatar_change', 'user', userId);
      }).immediate();
    } catch (error) {
      const status = error.status || 503;
      return res.status(status).json({ error: { code: error.code || 'AVATAR_UPDATE_FAILED', message: status === 404 ? 'Account not found' : 'Could not update avatar' } });
    }
    res.json({ data: { avatar } });
  });

  app.delete('/api/v1/users/me/avatar', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id);
    try {
      db.transaction(() => {
        const changed = db.prepare('UPDATE users SET avatar=NULL WHERE id=? AND enabled=1').run(userId);
        if (changed.changes !== 1) throw Object.assign(new Error('Account not found'), { status: 404, code: 'NOT_FOUND' });
        auditAccountMutation(req, 'account.avatar_remove', 'user', userId);
      }).immediate();
    } catch (error) {
      const status = error.status || 503;
      return res.status(status).json({ error: { code: error.code || 'AVATAR_REMOVE_FAILED', message: status === 404 ? 'Account not found' : 'Could not remove avatar' } });
    }
    res.json({ data: { avatar: null } });
  });

  app.get('/api/v1/devices', auth, (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).set('Cache-Control', 'no-store').json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Browser session required' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const rows = db.transaction(() => {
        const devices = db.prepare(`SELECT id,device_name,scopes,created_at,last_used_at,revoked_at
          FROM device_credentials WHERE user_id=? ORDER BY id DESC`).all(userId);
        recordRequiredAudit(req, { action: 'auth.devices.read', targetType: 'device', result: 'success' });
        return devices;
      }).immediate();
      const { safeScopes } = require('./device-scopes');
      res.set('Cache-Control', 'private, no-store').json({ data: rows.map(row => ({
        id: row.id, name: row.device_name, scopes: safeScopes(row.scopes),
        createdAt: row.created_at, lastUsedAt: row.last_used_at, revokedAt: row.revoked_at
      })) });
    } catch (error) {
      console.error('[DumpBox v1 devices] Inventory withheld:', String(error.message || error).slice(0, 160));
      res.status(503).set('Cache-Control', 'no-store').json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not load device credentials' } });
    }
  });

  app.post('/api/v1/devices', auth, (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Create device credentials from a browser session' } });
    const name = String(req.body?.name || '').trim();
    if (!name || name.length > 80) return res.status(400).json({ error: { code: 'INVALID_DEVICE_NAME', message: 'Device name must be 1–80 characters' } });
    const { normalizeDeviceScopes } = require('./device-scopes');
    let scopes;
    try { scopes = normalizeDeviceScopes(req.body?.scopes); }
    catch (error) { return res.status(error.status || 400).json({ error: { code: error.code || 'INVALID_DEVICE_SCOPES', message: error.message } }); }
    const token = `dbx_dev_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const createdAt = new Date().toISOString();
    let id;
    try {
      id = db.transaction(() => {
        const result = db.prepare(`INSERT INTO device_credentials(user_id,device_name,token_hash,scopes,created_at)
          VALUES(?,?,?,?,?)`).run(req.session.user.id, name, tokenHash, JSON.stringify(scopes), createdAt);
        const credentialId = Number(result.lastInsertRowid);
        recordRequiredAudit(req, { action: 'auth.device.create', targetType: 'device', targetId: credentialId, result: 'success' });
        return credentialId;
      }).immediate();
    } catch (error) {
      console.error('[DumpBox v1 devices] Could not create device credential:', String(error.message || error).slice(0, 200));
      return res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: 'DEVICE_CREATE_FAILED', message: 'Could not create device credential'
      } });
    }
    res.set('Cache-Control', 'no-store').status(201).json({ data: { id, name, scopes, createdAt }, token });
  });

  app.delete('/api/v1/devices/:id', auth, (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).set('Cache-Control', 'no-store').json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Browser session required' } });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: { code: 'INVALID_DEVICE_ID', message: 'Device ID is invalid' } });
    const revokedAt = new Date().toISOString();
    let revoked;
    try {
      revoked = db.transaction(() => {
        const result = db.prepare(`UPDATE device_credentials SET revoked_at=?
          WHERE id=? AND user_id=? AND revoked_at IS NULL`).run(revokedAt, id, req.authPrincipal?.user?.id ?? req.session.user.id);
        if (!result.changes) return false;
        recordRequiredAudit(req, { action: 'auth.device.revoke', targetType: 'device', targetId: id, result: 'success' });
        return true;
      }).immediate();
    } catch (error) {
      console.error('[DumpBox v1 devices] Could not revoke device credential:', String(error.message || error).slice(0, 200));
      return res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: 'DEVICE_REVOKE_FAILED', message: 'Could not revoke device credential'
      } });
    }
    if (!revoked) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Device not found' } });
    res.json({ data: { id, revokedAt } });
  });

  app.get('/api/v1/admin/users/:userId/devices', admin, (req, res) => {
    const userId = Number(req.params.userId);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return res.status(400).set('Cache-Control', 'no-store').json({ error: { code: 'INVALID_USER_ID', message: 'User ID is invalid' } });
    }
    try {
      const rows = db.transaction(() => {
        if (!db.prepare('SELECT id FROM users WHERE id=?').get(userId)) {
          throw Object.assign(new Error('User not found'), { status: 404, code: 'NOT_FOUND' });
        }
        const devices = db.prepare(`SELECT id,device_name,scopes,created_at,last_used_at,revoked_at
          FROM device_credentials WHERE user_id=? ORDER BY id DESC`).all(userId);
        recordRequiredAudit(req, { action: 'admin.devices.read', targetType: 'user', targetId: userId, result: 'success' });
        return devices;
      }).immediate();
      const { safeScopes } = require('./device-scopes');
      res.set('Cache-Control', 'no-store').json({ data: rows.map(row => ({
        id: row.id, name: row.device_name, scopes: safeScopes(row.scopes),
        createdAt: row.created_at, lastUsedAt: row.last_used_at, revokedAt: row.revoked_at
      })) });
    } catch (error) {
      const status = error.status || 503;
      console.error('[DumpBox v1 admin devices] Inventory failed:', String(error.message || error).slice(0, 200));
      res.status(status).set('Cache-Control', 'no-store').json({ error: {
        code: status === 404 ? 'NOT_FOUND' : 'ADMIN_DEVICE_INVENTORY_UNAVAILABLE',
        message: status === 404 ? 'User not found' : 'Could not load device credentials'
      } });
    }
  });

  app.delete('/api/v1/admin/users/:userId/devices/:id', admin, (req, res) => {
    const userId = Number(req.params.userId);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return res.status(400).set('Cache-Control', 'no-store').json({ error: { code: 'INVALID_USER_ID', message: 'User ID is invalid' } });
    }
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).set('Cache-Control', 'no-store').json({ error: { code: 'INVALID_DEVICE_ID', message: 'Device ID is invalid' } });
    }
    const revokedAt = new Date().toISOString();
    try {
      const result = db.transaction(() => {
        if (!db.prepare('SELECT id FROM users WHERE id=?').get(userId)) {
          throw Object.assign(new Error('User not found'), { status: 404, code: 'NOT_FOUND' });
        }
        const updated = db.prepare(`UPDATE device_credentials SET revoked_at=?
          WHERE id=? AND user_id=? AND revoked_at IS NULL`).run(revokedAt, id, userId);
        if (updated.changes !== 1) throw Object.assign(new Error('Device not found'), { status: 404, code: 'NOT_FOUND' });
        recordRequiredAudit(req, { action: 'admin.device.revoke', targetType: 'device', targetId: id, result: 'success' });
        return { id, revokedAt };
      }).immediate();
      res.set('Cache-Control', 'no-store').json({ data: result });
    } catch (error) {
      const status = error.status || 503;
      console.error('[DumpBox v1 admin devices] Revocation failed:', String(error.message || error).slice(0, 200));
      res.status(status).set('Cache-Control', 'no-store').json({ error: {
        code: status === 404 ? 'NOT_FOUND' : 'ADMIN_DEVICE_REVOKE_FAILED',
        message: status === 404 ? error.message : 'Could not revoke device credential'
      } });
    }
  });

  app.get('/api/v1/sessions', auth, (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).set('Cache-Control', 'no-store').json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Browser session required' } });
    const { listUserSessions } = require('./sessions');
    try {
      const sessions = db.transaction(() => {
        const rows = listUserSessions(db, req.session.user.id, req.sessionID);
        recordRequiredAudit(req, { action: 'auth.sessions.read', targetType: 'session', result: 'success' });
        return rows;
      }).immediate();
      res.set('Cache-Control', 'private, no-store').json({ data: sessions });
    } catch (error) {
      console.error('[DumpBox v1 sessions] Inventory withheld:', String(error.message || error).slice(0, 160));
      res.status(503).set('Cache-Control', 'no-store').json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not load sessions' } });
    }
  });

  app.delete('/api/v1/sessions/:id', auth, (req, res) => {
    if (req.authPrincipal?.type !== 'session') return res.status(403).set('Cache-Control', 'no-store').json({ error: { code: 'BROWSER_SESSION_REQUIRED', message: 'Browser session required' } });
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(req.params.id))) return res.status(400).json({ error: { code: 'INVALID_SESSION_ID', message: 'Session ID is invalid' } });
    const { findUserSession, removeSessionWithAudit } = require('./sessions');
    const userId = Number(req.session.user.id);
    const target = findUserSession(db, userId, req.params.id);
    if (!target) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Session not found' } });
    let removed;
    try {
      removed = removeSessionWithAudit(db, target.sid, userId, req, {
        action: 'auth.session.revoke', actorUserId: userId,
        targetType: 'session', targetId: req.params.id, result: 'success'
      }, audit);
    } catch (error) {
      console.error('[DumpBox v1 sessions] Could not atomically revoke session:', String(error.message || error).slice(0, 200));
      return res.status(503).set('Cache-Control', 'no-store').json({ error: { code: 'SESSION_REVOKE_FAILED', message: 'Could not revoke session' } });
    }
    if (!removed) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Session not found' } });
    if (target.sid === req.sessionID) {
      return req.session.destroy(error => {
        // The durable session row and its audit record already committed together.
        if (error) console.error('[DumpBox v1 sessions] Session-store cleanup failed after revocation:', String(error.message || error).slice(0, 200));
        res.clearCookie('connect.sid');
        res.set('Cache-Control', 'no-store').json({ data: { revoked: true } });
      });
    }
    res.set('Cache-Control', 'no-store').json({ data: { revoked: true } });
  });

  app.get('/api/v1/admin/audit', admin, (req, res) => {
    const beforeId = req.query.before === undefined ? null : Number(req.query.before);
    const limit = parseLimit(req.query.limit, 100);
    if ((beforeId !== null && (!Number.isSafeInteger(beforeId) || beforeId < 1)) || limit === null) {
      return res.status(400).json({ error: { code: 'INVALID_PAGINATION', message: 'Audit pagination is invalid' } });
    }
    try {
      if (typeof audit?.list !== 'function' || typeof audit?.record !== 'function') throw new Error('Audit service is unavailable');
      const items = audit.list({ beforeId, limit });
      audit.record(req, { action: 'admin.audit.read', result: 'success' });
      res.set('Cache-Control', 'no-store').json({ data: items });
    } catch (error) {
      console.error('[DumpBox v1 audit] Read failed:', String(error.message || error).slice(0, 200));
      res.status(503).json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not read administrative audit events' } });
    }
  });

  app.get('/api/v1/admin/overview', admin, (req, res) => {
    try {
      const users = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN enabled=1 THEN 1 ELSE 0 END) AS enabled, SUM(CASE WHEN role=\'ADMIN\' AND enabled=1 THEN 1 ELSE 0 END) AS admins FROM users').get();
      const files = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes FROM files WHERE trashed_at IS NULL').get();
      const trash = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size),0) AS bytes FROM files WHERE trashed_at IS NOT NULL').get();
      const now = new Date().toISOString();
      const activeShares = db.prepare(`SELECT
        (SELECT COUNT(*) FROM shares WHERE revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at>?)
          AND (max_downloads IS NULL OR download_count<max_downloads)
          AND (one_time=0 OR download_count=0)) +
        (SELECT COUNT(*) FROM folder_shares WHERE revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at>?)
          AND (max_downloads IS NULL OR download_count<max_downloads)
          AND (one_time=0 OR download_count=0)) +
        (SELECT COUNT(*) FROM share_bundles WHERE revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at>?)
          AND (max_downloads IS NULL OR download_count<max_downloads)
          AND (one_time=0 OR download_count=0)) AS count`).get(now, now, now).count;
      if (typeof audit?.record !== 'function') throw new Error('Security audit service is unavailable');
      audit.record(req, { action: 'admin.overview.read', targetType: 'admin_overview', targetId: 'summary', result: 'success' });
      res.set('Cache-Control', 'no-store').json({ data: {
        users: Number(users.total), enabled: Number(users.enabled || 0), admins: Number(users.admins || 0),
        activeFiles: { count: Number(files.count), bytes: Number(files.bytes) },
        trash: { count: Number(trash.count), bytes: Number(trash.bytes) }, activeShares: Number(activeShares)
      } });
    } catch (error) {
      console.error('[DumpBox v1 admin overview] Read failed:', String(error.message || error).slice(0, 200));
      res.status(503).json({ error: { code: 'ADMIN_OVERVIEW_UNAVAILABLE', message: 'Could not load the administrator overview' } });
    }
  });

  app.get('/api/v1/admin/users', admin, (req, res) => {
    const limit = parseLimit(req.query.limit, 50);
    const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
    if (limit === null || !Number.isSafeInteger(before) || before < 1) return res.status(400).json({ error: { code: 'INVALID_PAGINATION', message: 'User pagination is invalid' } });
    try {
      const rows = db.transaction(() => {
        const page = db.prepare(`SELECT id,username,role,enabled,quota_bytes,created_at,last_login,avatar
          FROM users WHERE id<? ORDER BY id DESC LIMIT ?`).all(before, limit + 1);
        recordRequiredAudit(req, { action: 'admin.users.list', targetType: 'user', result: 'success' });
        return page;
      }).immediate();
      const hasMore = rows.length > limit;
      res.set('Cache-Control', 'no-store').json({ data: rows.slice(0, limit).map(row => ({
        id: row.id, username: row.username, role: row.role, enabled: !!row.enabled,
        quotaBytes: Number(row.quota_bytes), createdAt: row.created_at,
        lastLoginAt: row.last_login, avatar: row.avatar || null
      })), page: { nextCursor: hasMore ? String(rows[limit - 1].id) : null, hasMore } });
    } catch (error) {
      console.error('[DumpBox v1 admin users] Inventory failed:', String(error.message || error).slice(0, 200));
      res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: error.code === 'AUDIT_UNAVAILABLE' ? 'AUDIT_UNAVAILABLE' : 'ADMIN_USER_INVENTORY_UNAVAILABLE',
        message: 'Could not load administrator user inventory'
      } });
    }
  });

  app.get('/api/v1/admin/users/:id', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'User ID is invalid' } });
    try {
      const row = db.transaction(() => {
        const current = db.prepare(`SELECT id,username,role,enabled,quota_bytes,created_at,last_login,avatar
          FROM users WHERE id=?`).get(id);
        if (!current) return null;
        recordRequiredAudit(req, { action: 'admin.user.read', targetType: 'user', targetId: id, result: 'success' });
        return current;
      }).immediate();
      if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found' } });
      res.set('Cache-Control', 'no-store').json({ data: { id: row.id, username: row.username,
        role: row.role, enabled: !!row.enabled, quotaBytes: Number(row.quota_bytes),
        createdAt: row.created_at, lastLoginAt: row.last_login, avatar: row.avatar || null } });
    } catch (error) {
      console.error('[DumpBox v1 admin user] Read failed:', String(error.message || error).slice(0, 200));
      res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: error.code === 'AUDIT_UNAVAILABLE' ? 'AUDIT_UNAVAILABLE' : 'ADMIN_USER_READ_UNAVAILABLE',
        message: 'Could not load administrator user details'
      } });
    }
  });

  app.post('/api/v1/admin/users', admin, async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const role = req.body?.role === undefined ? 'USER' : req.body.role;
    const quotaGb = Number(req.body?.quotaGb ?? 50);
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return res.status(400).json({ error: { code: 'INVALID_USERNAME', message: 'Username must be 3–32 characters and use letters, numbers, dot, dash or underscore' } });
    const passwordError = accountPasswordError(password);
    if (passwordError) return res.status(400).json({ error: { code: 'INVALID_PASSWORD', message: `${passwordError}.` } });
    if (!['USER', 'ADMIN'].includes(role)) return res.status(400).json({ error: { code: 'INVALID_ROLE', message: 'Role must be USER or ADMIN' } });
    if (!Number.isFinite(quotaGb) || quotaGb < 1 || quotaGb > 10000) return res.status(400).json({ error: { code: 'INVALID_QUOTA', message: 'Quota must be between 1 GB and 10000 GB' } });
    if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return res.status(409).json({ error: { code: 'USERNAME_EXISTS', message: 'Username already exists' } });
    try {
      const hash = await bcrypt.hash(password, 12);
      const createdAt = new Date().toISOString();
      const id = db.transaction(() => {
        const info = db.prepare(`INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
          VALUES(?,?,?,1,?,?)`).run(username, hash, role, Math.round(quotaGb * 1024 ** 3), createdAt);
        const createdId = Number(info.lastInsertRowid);
        auditAdminUserMutation(req, 'admin.user.create', createdId);
        return createdId;
      }).immediate();
      res.status(201).json({ data: { id, username, role, enabled: true,
        quotaBytes: Math.round(quotaGb * 1024 ** 3), createdAt, lastLoginAt: null, avatar: null } });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: { code: 'USERNAME_EXISTS', message: 'Username already exists' } });
      console.error('[DumpBox v1 admin users] Create failed:', error.message);
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || 'USER_CREATE_FAILED', message: 'Could not create user' } });
    }
  });

  app.patch('/api/v1/admin/users/:id', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'User ID is invalid' } });
    const changes = req.body;
    const allowed = new Set(['role', 'enabled', 'quotaGb']);
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length || Object.keys(changes).some(key => !allowed.has(key))) return res.status(400).json({ error: { code: 'INVALID_USER_UPDATE', message: 'User changes are invalid' } });
    if (changes.role !== undefined && !['USER', 'ADMIN'].includes(changes.role)) return res.status(400).json({ error: { code: 'INVALID_ROLE', message: 'Role must be USER or ADMIN' } });
    if (changes.enabled !== undefined && typeof changes.enabled !== 'boolean') return res.status(400).json({ error: { code: 'INVALID_ENABLED_STATE', message: 'enabled must be a boolean' } });
    const quotaBytes = changes.quotaGb === undefined ? null : Number(changes.quotaGb) * 1024 ** 3;
    if (quotaBytes !== null && (!Number.isSafeInteger(Math.round(quotaBytes)) || quotaBytes < 1024 ** 3 || quotaBytes > 10000 * 1024 ** 3)) return res.status(400).json({ error: { code: 'INVALID_QUOTA', message: 'Quota must be between 1 GB and 10000 GB' } });
    try {
      const row = db.transaction(() => {
        const current = db.prepare('SELECT * FROM users WHERE id=?').get(id);
        if (!current) throw Object.assign(new Error('Account not found'), { status: 404 });
        const role = changes.role ?? current.role;
        const enabled = changes.enabled === undefined ? Number(current.enabled) : Number(changes.enabled);
        const actorId = Number(req.session.user.id);
        if (actorId === id && !enabled) throw Object.assign(new Error('You cannot disable your own account'), { status: 400 });
        if (current.role === 'ADMIN' && current.enabled && (role !== 'ADMIN' || !enabled)) {
          const others = db.prepare("SELECT COUNT(*) AS count FROM users WHERE id<>? AND role='ADMIN' AND enabled=1").get(id).count;
          if (Number(others) < 1) throw Object.assign(new Error('Cannot remove the last active admin'), { status: 400 });
        }
        db.prepare('UPDATE users SET role=?,enabled=?,quota_bytes=? WHERE id=?')
          .run(role, enabled, quotaBytes === null ? current.quota_bytes : Math.round(quotaBytes), id);
        if (Number(current.enabled) === 1 && enabled === 0) require('./sessions').revokeUserCredentials(db, id);
        auditAdminUserMutation(req, 'admin.user.update', id);
        return db.prepare('SELECT id,username,role,enabled,quota_bytes,created_at,last_login,avatar FROM users WHERE id=?').get(id);
      }).immediate();
      res.json({ data: { id: row.id, username: row.username, role: row.role,
        enabled: !!row.enabled, quotaBytes: Number(row.quota_bytes), createdAt: row.created_at,
        lastLoginAt: row.last_login, avatar: row.avatar || null } });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: { code: error.code || (error.status === 404 ? 'NOT_FOUND' : error.status === 503 ? 'AUDIT_UNAVAILABLE' : 'INVALID_USER_UPDATE'), message: error.status >= 500 ? 'Could not update user' : error.message } });
      console.error('[DumpBox v1 admin users] Update failed:', error.message);
      res.status(500).json({ error: { code: 'USER_UPDATE_FAILED', message: 'Could not update user' } });
    }
  });

  app.delete('/api/v1/admin/users/:id', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ error: { code: 'INVALID_USER_ID', message: 'User ID is invalid' } });
    }
    try {
      deleteAdminUser(db, id, {
        actorUserId: req.session.user.id,
        recordAudit: userId => auditAdminUserMutation(req, 'admin.user.delete', userId)
      });
      res.set('Cache-Control', 'no-store').json({ data: { id, deleted: true } });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500 && status !== 503) console.error('[DumpBox v1 admin users] Delete failed:', String(error.message || error).slice(0, 200));
      res.status(status).set('Cache-Control', 'no-store').json({ error: {
        code: error.code || 'USER_DELETE_FAILED',
        message: status >= 500 ? 'Could not delete user' : error.message,
        ...(error.owned ? { details: error.owned } : {})
      } });
    }
  });

  app.get('/api/v1/admin/jobs', admin, (req, res) => {
    const limit = parseLimit(req.query.limit, 50);
    const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
    if (limit === null || !Number.isSafeInteger(before) || before < 1) return res.status(400).json({ error: { code: 'INVALID_PAGINATION', message: 'Job pagination is invalid' } });
    try {
      const jobs = db.transaction(() => {
        const rows = queue.list({ limit, before });
        recordRequiredAudit(req, { action: 'admin.jobs.list', targetType: 'job', result: 'success' });
        return rows.map(row => ({ id: row.id, type: row.type, status: row.status,
          attempts: row.attempts, maxAttempts: row.max_attempts, availableAt: row.available_at,
          leaseUntil: row.lease_until, lastError: row.last_error, result: row.result,
          cancellationRequested: row.cancel_requested_at != null,
          createdAt: row.created_at, updatedAt: row.updated_at }));
      }).immediate();
      res.set('Cache-Control', 'no-store').json({ data: jobs });
    } catch (error) {
      console.error('[DumpBox v1 admin jobs] Inventory failed:', String(error.message || error).slice(0, 200));
      res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: error.code === 'AUDIT_UNAVAILABLE' ? 'AUDIT_UNAVAILABLE' : 'ADMIN_JOB_INVENTORY_UNAVAILABLE',
        message: 'Could not load background jobs'
      } });
    }
  });

  app.get('/api/v1/admin/jobs/:id', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: { code: 'INVALID_JOB_ID', message: 'Job ID is invalid' } });
    try {
      const row = db.transaction(() => {
        const current = queue.get(id);
        if (!current) return null;
        recordRequiredAudit(req, { action: 'admin.job.read', targetType: 'job', targetId: id, result: 'success' });
        return current;
      }).immediate();
      if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Job not found' } });
      res.set('Cache-Control', 'no-store').json({ data: { id: row.id, type: row.type, status: row.status,
        attempts: row.attempts, maxAttempts: row.max_attempts, availableAt: row.available_at,
        leaseUntil: row.lease_until, lastError: row.last_error, result: row.result,
        cancellationRequested: row.cancel_requested_at != null,
        createdAt: row.created_at, updatedAt: row.updated_at } });
    } catch (error) {
      console.error('[DumpBox v1 admin jobs] Detail read failed:', String(error.message || error).slice(0, 200));
      res.status(503).set('Cache-Control', 'no-store').json({ error: {
        code: error.code === 'AUDIT_UNAVAILABLE' ? 'AUDIT_UNAVAILABLE' : 'ADMIN_JOB_READ_UNAVAILABLE',
        message: 'Could not load background job'
      } });
    }
  });

  app.post('/api/v1/admin/jobs/:id/cancel', admin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: { code: 'INVALID_JOB_ID', message: 'Job ID is invalid' } });
    if (!queue.get(id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Job not found' } });
    let result;
    try { result = queue.requestCancelWithAudit(id, req, audit); }
    catch (error) {
      console.error('[DumpBox v1 admin jobs] Could not audit cancellation:', error.message);
      return res.status(503).json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not cancel the job because its audit record could not be saved' } });
    }
    if (!result) return res.status(409).json({ error: { code: 'JOB_NOT_CANCELLABLE', message: 'Job is no longer cancellable' } });
    res.status(result.status === 'cancellation_requested' ? 202 : 200)
      .json({ data: { id, status: result.status } });
  });

  app.get('/api/v1/files', auth, (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = parseFileCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    const userId = req.authPrincipal?.user?.id ?? req.session.user.id;
    const rows = cursor === null
      ? db.prepare(`SELECT id,original_name,size,mime,created_at,folder FROM files
          WHERE user_id=? AND trashed_at IS NULL ORDER BY id DESC LIMIT ?`).all(userId, limit + 1)
      : db.prepare(`SELECT id,original_name,size,mime,created_at,folder FROM files
          WHERE user_id=? AND trashed_at IS NULL AND id<? ORDER BY id DESC LIMIT ?`).all(userId, cursor, limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(row => ({
      id: row.id, name: row.original_name, size: row.size, mimeType: row.mime,
      createdAt: row.created_at, folderPath: row.folder
    }));
    res.json({ data: items, page: { nextCursor: hasMore ? Buffer.from(String(rows[limit - 1].id)).toString('base64url') : null, hasMore } });
  });

  app.post('/api/v1/files', auth, reserveUpload, parseUploadArray, (req, res) => {
    const uploaded = req.files || [];
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    let committed = false;
    try {
      if (!uploaded.length) return res.status(400).json({ error: { code: 'EMPTY_UPLOAD', message: 'Choose at least one file' } });
      const folderPath = cleanFolderPath(req.body?.folder || '');
      if (folderPath && folderPath !== DUMP_FOLDER) require('./db').ensureFolderTreeForUser(folderPath, userId);
      const result = commitUploadedFiles({ db, managedFiles, userId, uploads: uploaded, folder: folderPath,
        uniqueStoredName, reservation: req.dumpboxQuotaReservation || null,
        afterRowsInserted: rows => rows.forEach(file => recordRequiredAudit(req, { action: 'file.upload', targetType: 'file', targetId: file.id, result: 'success' })) });
      if (req.dumpboxQuotaReservation) req.dumpboxQuotaReservationConsumed = true;
      committed = true;
      broadcast?.('files', userId);
      res.status(201).json({ data: { folderPath, files: result.entries.map(file => ({
        id: file.id, name: file.name, size: file.size, mimeType: file.mimeType,
        createdAt: file.createdAt, folderPath
      })) } });
    } catch (error) {
      if (!committed) {
        if (req.dumpboxQuotaReservation && !req.dumpboxQuotaReservationConsumed && !req.dumpboxQuotaReservationReleased) {
          try {
            releaseQuotaReservation(db, req.dumpboxQuotaReservation.id, userId);
            req.dumpboxQuotaReservationReleased = true;
          } catch (releaseError) {
            console.error('[DumpBox v1 quota] Could not release failed upload reservation:', releaseError.message);
          }
        }
        for (const file of uploaded) {
          try { fs.unlinkSync(managedFiles.resolve(file.filename, 'active')); }
          catch (cleanupError) { if (cleanupError.code !== 'ENOENT') console.error('[DumpBox v1 upload] Cleanup failed:', cleanupError.message); }
        }
      }
      const status = Number(error.status) || 500;
      res.status(status).json({ error: { code: error.code || (status === 413 ? 'QUOTA_EXCEEDED' : 'UPLOAD_FAILED'),
        message: status >= 500 ? 'Could not save uploaded files' : error.message } });
    }
  });

  app.get('/api/v1/files/:id/content', auth, (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    const row = db.prepare(`SELECT id,original_name,stored_name,mime,size,user_id,storage_root,folder FROM files
      WHERE id=? AND user_id=? AND trashed_at IS NULL`).get(id, userId);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
    try {
      return sendManagedFile(req, res, managedFiles, row.stored_name, { filename: row.original_name, row,
        mimeType: row.mime || 'application/octet-stream', onOpen: () => recordFileRead(req, 'file.download', row.id) });
    } catch (error) {
      const status = error.status === 503 ? 503 : 404;
      if (res.headersSent) return res.destroy(error);
      res.removeHeader('Content-Type');
      return res.status(status).json({ error: { code: status === 503 ? 'AUDIT_UNAVAILABLE' : 'NOT_FOUND',
        message: status === 503 ? 'Could not authorize file content access' : 'File content is unavailable' } });
    }
  });

  app.get('/api/v1/files/:id/preview', auth, (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    const row = db.prepare(`SELECT id,original_name,stored_name,mime,trashed_at,user_id,storage_root,folder FROM files
      WHERE id=? AND user_id=?`).get(id, userId);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
    const headers = { 'X-Frame-Options': 'SAMEORIGIN' };
    const csp = activeContentCspForMime(row.mime);
    if (csp) headers['Content-Security-Policy'] = csp;
    try {
      return sendManagedFile(req, res, managedFiles, row.stored_name, {
        area: row.trashed_at ? 'trash' : 'active', filename: row.original_name, row,
        mimeType: row.mime || 'application/octet-stream', inline: true, headers,
        onOpen: () => recordFileRead(req, 'file.preview', row.id)
      });
    } catch (error) {
      if (res.headersSent) return res.destroy(error);
      const status = error.status === 503 ? 503 : error.status === 400 ? 400 : 404;
      const code = status === 503 ? 'AUDIT_UNAVAILABLE' : status === 400 ? 'INVALID_PREVIEW' : 'CONTENT_UNAVAILABLE';
      res.removeHeader('Content-Type');
      return res.status(status).json({ error: { code, message: status === 503 ? 'Could not authorize file preview' : 'File content is unavailable' } });
    }
  });

  app.post('/api/v1/files/zip', auth, async (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    const rawFileIds = req.body?.files === undefined ? [] : req.body.files;
    const rawFolders = req.body?.folders === undefined ? [] : req.body.folders;
    if (!Array.isArray(rawFileIds) || !Array.isArray(rawFolders) || rawFileIds.length + rawFolders.length < 1 ||
        rawFileIds.length + rawFolders.length > 100 ||
        rawFileIds.some(value => typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) ||
        rawFolders.some(value => typeof value !== 'string')) {
      return res.status(400).json({ error: { code: 'INVALID_ITEMS', message: 'Select between 1 and 100 valid files or folders' } });
    }
    let folders;
    try { folders = [...new Set(rawFolders.map(cleanFolderPath))]; }
    catch { return res.status(400).json({ error: { code: 'INVALID_PATH', message: 'Folder selection is invalid' } }); }
    const entries = new Map();
    const add = (row, zipName) => {
      if (!entries.has(Number(row.id))) {
        const safeName = safeArchiveEntryName(zipName);
        entries.set(Number(row.id), { row, zipName: safeName });
      }
    };
    for (const value of rawFileIds) {
      const row = db.prepare(`SELECT id,original_name,stored_name,mime,folder,user_id,storage_root FROM files
        WHERE id=? AND user_id=? AND trashed_at IS NULL`).get(value, userId);
      if (!row) return res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: 'One or more selected files are unavailable' } });
      add(row, row.folder ? `${row.folder}/${row.original_name}` : row.original_name);
    }
    for (const folder of folders) {
      const folderRow = db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?').get(userId, folder);
      if (!folderRow) return res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: 'One or more selected folders are unavailable' } });
      if (folder === '@smb' || folder.startsWith('@smb/')) {
        return res.status(400).json({ error: { code: 'INTERNAL_NAMESPACE', message: 'This folder is managed internally and cannot be shared' } });
      }
      const rows = db.prepare(`SELECT id,original_name,stored_name,mime,folder,user_id,storage_root FROM files
        WHERE user_id=? AND trashed_at IS NULL AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
        .all(userId, folder, `${folder.replace(/[\\%_]/g, '\\$&')}/%`);
      for (const row of rows) {
        const relative = row.folder === folder ? row.original_name : `${row.folder.slice(folder.length + 1)}/${row.original_name}`;
        add(row, folder ? `${folder}/${relative}` : relative);
      }
    }
    if (!entries.size) return res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: 'No available files were selected' } });
    if (entries.size > 256) return res.status(413).json({ error: { code: 'ZIP_FILE_LIMIT', message: 'A ZIP request can contain at most 256 files' } });

    const opened = [];
    try {
      for (const item of entries.values()) {
        const stream = managedFiles.createReadStreamOwned(item.row, { area: 'active' });
        opened.push({ ...item, stream });
      }
      for (const item of opened) recordFileRead(req, 'file.zip', item.row.id);
    } catch (error) {
      for (const item of opened) item.stream.destroy();
      const status = error.status || 404;
      return res.status(status).json({ error: {
        code: error.code || (status === 503 ? 'AUDIT_UNAVAILABLE' : 'CONTENT_UNAVAILABLE'),
        message: status >= 500 ? 'Could not authorize ZIP download' : 'One or more file contents are unavailable'
      } });
    }

    res.status(200).set({ 'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="dumpbox-download.zip"',
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    const archive = archiver('zip', { zlib: { level: 6 } });
    let finished = false;
    const closeSources = () => { for (const item of opened) if (!item.stream.destroyed) item.stream.destroy(); };
    const failArchive = error => {
      if (finished) return;
      finished = true;
      closeSources();
      console.error('[DumpBox v1 ZIP] Archive stream failed:', String(error?.message || error).slice(0, 200));
      if (!res.headersSent) res.status(500).json({ error: { code: 'ZIP_FAILED', message: 'Could not create ZIP download' } });
      else res.destroy(error);
    };
    archive.on('warning', error => { if (error.code !== 'ENOENT') failArchive(error); });
    archive.on('error', failArchive);
    res.once('close', () => { if (!res.writableFinished) { finished = true; closeSources(); archive.destroy(); } });
    for (const item of opened) archive.append(item.stream, { name: item.zipName });
    archive.pipe(res);
    try { Promise.resolve(archive.finalize()).catch(failArchive); }
    catch (error) { failArchive(error); }
  });

  app.get('/api/v1/files/:id', auth, (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const userId = req.authPrincipal?.user?.id ?? req.session.user.id;
    const row = db.prepare(`SELECT id,original_name,size,mime,created_at,folder,trashed_at FROM files
      WHERE id=? AND user_id=?`).get(id, userId);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
    res.json({ data: { id: row.id, name: row.original_name, size: row.size, mimeType: row.mime,
      createdAt: row.created_at, folderPath: row.folder, trashedAt: row.trashed_at } });
  });

  app.post('/api/v1/files/:id/rename', auth, (req, res) => {
    const fileId = parsePositiveId(req.params.id);
    if (fileId === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const renamed = fileMetadata.rename({ req, userId, fileId, requestedName: req.body?.name });
      const { id, name } = renamed;
      broadcast?.('files', userId);
      return res.json({ data: { id, name } });
    } catch (error) {
      const status = error.status || 500;
      return res.status(status).json({ error: { code: error.code || 'RENAME_FAILED', message: status >= 500 ? 'Could not rename file' : error.message } });
    }
  });

  app.post('/api/v1/files/:id/move', auth, (req, res) => {
    const fileId = parsePositiveId(req.params.id);
    if (fileId === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const moved = fileMetadata.move({ req, userId, fileId, requestedFolder: req.body?.folder || '' });
      broadcast?.('files', userId);
      return res.json({ data: moved });
    } catch (error) {
      const status = error.status || 500;
      return res.status(status).json({ error: { code: error.code || 'MOVE_FAILED', message: status >= 500 ? 'Could not move file' : error.message } });
    }
  });

  app.post('/api/v1/files/:id/copy', auth, (req, res) => {
    const id = parsePositiveId(req.params.id), userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const source = db.prepare('SELECT * FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(id, userId);
    if (!source) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
    let folder;
    try { folder = cleanFolderPath(req.body?.folder || source.folder || ''); }
    catch (error) { return res.status(400).json({ error: { code: 'INVALID_PATH', message: error.message } }); }
    if (folder && !require('./db').folderExistsForUser(folder, userId)) return res.status(404).json({ error: { code: 'DESTINATION_NOT_FOUND', message: 'Destination folder not found' } });
    let name = source.original_name;
    const path = require('node:path'), extension = path.extname(name), base = path.basename(name, extension);
    for (let index = 1; db.prepare('SELECT 1 FROM files WHERE original_name=? AND folder=? AND user_id=? AND trashed_at IS NULL').get(name, folder, userId); index++) {
      if (index > 10000) return res.status(409).json({ error: { code: 'NAME_CONFLICT', message: 'Could not find an available destination name' } });
      name = `${base} (${index})${extension}`;
    }
    const bytes = Number(source.size || 0);
    let reservation = null, copied = false, committed = false;
    let storedName;
    try {
      if (bytes > 0) reservation = reserveUserQuota(db, userId, bytes, { operation: 'api-v1-file-copy' });
      const targetRow = { user_id: userId, storage_root: 'subtree', folder };
      for (let attempt = 0; attempt < 5; attempt++) {
        storedName = uniqueStoredName(name);
        try { managedFiles.copyStoredFileOwned(source, { ...targetRow, stored_name: storedName }); copied = true; break; }
        catch (error) { if (error.code !== 'EEXIST' || attempt === 4) throw error; }
      }
      const insertedId = db.transaction(() => {
        const write = () => {
          assertUserQuota(db, userId, bytes);
          return db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
            VALUES(?,?,?,?,?,?,?,?)`).run(name, storedName, source.size, source.mime, new Date().toISOString(), folder, userId, 'subtree');
        };
        const inserted = reservation ? consumeQuotaReservation(db, reservation.id, userId, write) : write();
        const newId = Number(inserted.lastInsertRowid);
        recordRequiredAudit(req, { action: 'file.copy', targetType: 'file', targetId: newId, result: 'success' });
        return newId;
      }).immediate();
      committed = true;
      if (reservation) reservation = null;
      const newId = insertedId;
      broadcast?.('files', userId);
      res.status(201).json({ data: { id: newId, name, size: Number(source.size), mimeType: source.mime, folderPath: folder } });
    } catch (error) {
      if (!committed && reservation) { try { releaseQuotaReservation(db, reservation.id, userId); } catch (cleanupError) { console.error('[DumpBox v1 copy] Reservation cleanup failed:', cleanupError.message); } }
      if (!committed && copied) { try { fs.unlinkSync(managedFiles.ownerPath({ user_id: userId, stored_name: storedName, storage_root: 'subtree', folder }, 'active')); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') console.error('[DumpBox v1 copy] File rollback failed:', cleanupError.message); } }
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || (status === 413 ? 'QUOTA_EXCEEDED' : 'COPY_FAILED'), message: status >= 500 ? 'Could not copy file' : error.message } });
    }
  });

  app.get('/api/v1/folders', auth, (req, res) => {
    const userId = req.authPrincipal?.user?.id ?? req.session.user.id;
    const limit = parseLimit(req.query.limit);
    const cursor = parseSearchCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    const rawPath = req.query.path === undefined ? '' : String(req.query.path);
    if (rawPath.length > 1024 || rawPath.startsWith('/') || rawPath.endsWith('/') ||
        (rawPath !== '' && rawPath.split('/').some(part => !part || part === '.' || part === '..' || /[\\\0]/.test(part)))) {
      return res.status(400).json({ error: { code: 'INVALID_PATH', message: 'Folder path is invalid' } });
    }
    // Public virtual paths (DUMP, FILES, DUMP/...) map to the legacy logical
    // paths stored in SQLite. Only the public root exposes virtual entries.
    const folderPath = vr.toLogical(rawPath);
    const prefix = folderPath ? `${folderPath}/` : '';
    const childRows = db.prepare(`WITH children AS (
      SELECT id,name,path AS folder_path,created_at,'folder' AS kind,NULL AS size,NULL AS mime
        FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\'
          AND instr(substr(path,length(?)+1),'/')=0
          AND path NOT LIKE '@smb' ESCAPE '\\' AND path NOT LIKE '@smb/%' ESCAPE '\\'
          AND path NOT LIKE '@dump' ESCAPE '\\'
      UNION ALL
      SELECT id,original_name AS name,folder AS folder_path,created_at,'file' AS kind,size,mime
        FROM files WHERE user_id=? AND trashed_at IS NULL AND folder=?
    ) SELECT id,name,folder_path,created_at,kind,size,mime FROM children
      ${cursor ? `WHERE name COLLATE NOCASE>? OR (name COLLATE NOCASE=? AND
        (kind>? OR (kind=? AND id>?)))` : ''}
      ORDER BY name COLLATE NOCASE,kind,id LIMIT ?`)
      .all(
        userId,
        `${prefix.replace(/[\\%_]/g, ch => `\\${ch}`)}%`, prefix,
        userId, folderPath,
        ...(cursor ? [cursor.name, cursor.name, cursor.kind, cursor.kind, cursor.id] : []),
        limit + 1
      );
    const hasMore = childRows.length > limit;
    const visible = childRows.slice(0, limit);
    const items = visible.map(row => ({
      id: row.id, kind: row.kind,
      name: row.kind === 'folder' && row.folder_path === DUMP_FOLDER
        ? 'DUMP' : row.name,
      createdAt: row.created_at,
      ...(row.kind === 'folder'
        ? { path: row.folder_path === DUMP_FOLDER ? 'DUMP' : vr.fromLogical(row.folder_path) }
        : { size: row.size, mimeType: row.mime, folderPath: vr.fromLogical(row.folder_path) })
    }));
    // Only the public collection root exposes exactly the two virtual roots;
    // its former children live under the FILES virtual root.
    const visibleItems = rawPath === '' ? [
      ...vr.virtualRootRows().map(row => ({
        id: row.id, kind: 'folder', name: row.name, createdAt: row.created_at, path: row.path, virtual: true
      }))
    ] : items;
    const folders = visibleItems.filter(item => item.kind === 'folder')
      .map(({ kind, ...folder }) => folder);
    const files = visibleItems.filter(item => item.kind === 'file')
      .map(({ kind, ...file }) => file);
    const tail = visible.at(-1);
    res.json({ data: {
      path: folderPath,
      items, folders, files
    }, page: { nextCursor: hasMore && tail ? encodeCursor({ name: tail.name, kind: tail.kind, id: tail.id }) : null, hasMore } });
  });

  app.post('/api/v1/folders', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const created = createFolder({ db, userId, rawName: req.body?.name,
        rawParent: req.body?.parent, cleanFolderPath, dumpFolder: DUMP_FOLDER, audit, req });
      broadcast?.('files', userId);
      res.status(201).json({ data: created });
    } catch (error) {
      const status = error.status || (error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500);
      const code = error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'FOLDER_EXISTS' : error.code || 'FOLDER_CREATE_FAILED';
      if (status >= 500 && status !== 503) console.error('[DumpBox v1 folders] Create failed:', error.message);
      const message = error.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'A folder with that name already exists'
        : status >= 500 && status !== 503 ? 'Could not create folder' : error.message;
      res.status(status).json({ error: { code: status >= 500 && status !== 503 ? 'FOLDER_CREATE_FAILED' : code, message } });
    }
  });

  app.get('/api/v1/trash', auth, (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = parseFileCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    const userId = req.authPrincipal?.user?.id ?? req.session.user.id;
    const rows = cursor === null
      ? db.prepare(`SELECT id,original_name,size,mime,created_at,trashed_at,folder FROM files
          WHERE user_id=? AND trashed_at IS NOT NULL ORDER BY id DESC LIMIT ?`).all(userId, limit + 1)
      : db.prepare(`SELECT id,original_name,size,mime,created_at,trashed_at,folder FROM files
          WHERE user_id=? AND trashed_at IS NOT NULL AND id<? ORDER BY id DESC LIMIT ?`).all(userId, cursor, limit + 1);
    const hasMore = rows.length > limit;
    const data = rows.slice(0, limit).map(row => ({ id: row.id, name: row.original_name,
      size: row.size, mimeType: row.mime, createdAt: row.created_at,
      trashedAt: row.trashed_at, folderPath: row.folder }));
    res.json({ data, page: { nextCursor: hasMore ? Buffer.from(String(rows[limit - 1].id)).toString('base64url') : null, hasMore } });
  });

  app.get('/api/v1/trash/folders', auth, (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = parseFileCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    try {
      const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
      const result = folderLifecycle.list(userId, { limit, cursor, req });
      res.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || 'FOLDER_TRASH_LIST_FAILED', message: status >= 500 ? 'Could not list folders in Trash' : error.message } });
    }
  });

  app.post('/api/v1/folders/:id/trash', auth, (req, res) => {
    const id = Number(req.params.id), userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const result = folderLifecycle.trashOne(id, userId, { req });
      if (!result) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Folder not found' } });
      broadcast?.('files', userId);
      res.json({ data: result });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || 'FOLDER_TRASH_FAILED', message: status >= 500 ? 'Could not move folder to Trash' : error.message } });
    }
  });

  app.post('/api/v1/trash/folders/:id/restore', auth, (req, res) => {
    const id = Number(req.params.id), userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const result = folderLifecycle.restoreOne(id, userId, { req });
      if (!result) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Folder Trash entry not found' } });
      broadcast?.('files', userId);
      res.json({ data: result });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || 'FOLDER_RESTORE_FAILED', message: status >= 500 ? 'Could not restore folder from Trash' : error.message } });
    }
  });

  // Keep the native API's trash mutations on the managed storage service so
  // ownership, no-overwrite moves, and database state change as one operation.
  app.post('/api/v1/files/:id/trash', auth, (req, res) => {
    const id = parsePositiveId(req.params.id), userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    try {
      const result = fileLifecycle.trashOne(id, userId, { req });
      if (!result) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
      if (result.missing) return res.status(404).json({ error: { code: 'CONTENT_MISSING', message: 'File content is unavailable' } });
      broadcast?.('files', userId);
      res.json({ data: { id, trashed: true } });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || (status === 409 ? 'CONFLICT' : 'TRASH_FAILED'), message: status >= 500 ? 'Could not move file to Trash' : error.message } });
    }
  });

  app.post('/api/v1/trash/:id/restore', auth, (req, res) => {
    const id = parsePositiveId(req.params.id), userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    try {
      const result = fileLifecycle.restoreOne(id, userId, { req });
      if (!result) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trashed file not found' } });
      if (result.missing) return res.status(410).json({ error: { code: 'CONTENT_MISSING', message: 'Trashed file content is unavailable' } });
      broadcast?.('files', userId);
      res.json({ data: { id, restored: true } });
    } catch (error) {
      const status = error.status || 500;
      const code = error.code || (status === 409 ? 'CONFLICT' : status === 413 ? 'QUOTA_EXCEEDED' : 'RESTORE_FAILED');
      res.status(status).json({ error: { code, message: status >= 500 ? 'Could not restore file' : error.message } });
    }
  });

  app.delete('/api/v1/trash/:id', auth, (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (id === null) return res.status(400).json({ error: { code: 'INVALID_FILE_ID', message: 'File ID is invalid' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const result = fileLifecycle.deleteOne(id, userId, { req });
      if (!result) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trashed file not found' } });
      broadcast?.('files', userId);
      res.json({ data: { id, deleted: true, cleanupPending: result.cleanupPending > 0 } });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || (status === 409 ? 'CONFLICT' : 'DELETE_FAILED'), message: status >= 500 ? 'Could not permanently delete file' : error.message } });
    }
  });

  app.delete('/api/v1/trash', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const result = fileLifecycle.empty(userId, { req });
      if (result.count) broadcast?.('files', userId);
      res.json({ data: { deletedCount: result.count, cleanupPending: result.cleanupPending > 0 } });
    } catch (error) {
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || (status === 409 ? 'CONFLICT' : 'DELETE_FAILED'), message: status >= 500 ? 'Could not empty Trash' : error.message } });
    }
  });

  app.get('/api/v1/shares', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const shares = db.transaction(() => {
        const files = db.prepare(`SELECT s.token,s.created_at,s.expires_at,s.max_downloads,s.download_count,s.one_time,s.revoked_at,s.password_hash,
          f.id AS item_id,f.original_name AS item_name,'file' AS item_type,'file' AS share_type FROM shares s JOIN files f ON f.id=s.file_id
          WHERE s.created_by=? ORDER BY s.created_at DESC`).all(userId);
        const folders = db.prepare(`SELECT s.token,s.created_at,s.expires_at,s.max_downloads,s.download_count,s.one_time,s.revoked_at,s.password_hash,
          f.id AS item_id,f.name AS item_name,'folder' AS item_type,'folder' AS share_type FROM folder_shares s JOIN folders f ON f.id=s.folder_id
          WHERE s.created_by=? ORDER BY s.created_at DESC`).all(userId);
        const bundles = db.prepare(`SELECT b.token,b.created_at,b.expires_at,b.max_downloads,b.download_count,b.one_time,b.revoked_at,b.password_hash,
          i.item_type,i.file_id,i.folder_id,'bundle' AS share_type,COALESCE(f.original_name,fo.name) AS item_name,COALESCE(f.id,fo.id) AS item_id
          FROM share_bundles b JOIN share_bundle_items i ON i.bundle_id=b.id
          LEFT JOIN files f ON i.file_id=f.id LEFT JOIN folders fo ON i.folder_id=fo.id
          WHERE b.user_id=? ORDER BY b.created_at DESC,b.id,i.id`).all(userId);
        const grouped = new Map();
        for (const row of [...files, ...folders, ...bundles]) {
          let item = grouped.get(row.token);
          if (!item) {
            item = { token: row.token, type: row.share_type,
              createdAt: row.created_at, expiresAt: row.expires_at, maxDownloads: row.max_downloads,
              downloadCount: row.download_count, oneTime: !!row.one_time, revoked: !!row.revoked_at, items: [] };
            item.passwordRequired = !!row.password_hash;
            grouped.set(row.token, item);
          }
          item.items.push({ type: row.item_type, id: row.item_id, name: row.item_name });
        }
        const data = [...grouped.values()];
        recordRequiredAudit(req, { action: 'share.list', targetType: 'share', result: 'success' });
        return data;
      }).immediate();
      res.set('Cache-Control', 'private, no-store').json({ data: shares });
    } catch (error) {
      const status = error.status || 503;
      res.status(status).set('Cache-Control', 'no-store').json({ error: {
        code: error.code || (status === 503 ? 'AUDIT_UNAVAILABLE' : 'SHARE_LIST_FAILED'),
        message: status === 503 ? 'Could not load shares because auditing is unavailable' : 'Could not load shares'
      } });
    }
  });

  app.post('/api/v1/shares', auth, async (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    const fileIds = Array.isArray(req.body?.files) ? [...new Set(req.body.files.map(Number))] : [];
    const folderIds = Array.isArray(req.body?.folders) ? [...new Set(req.body.folders.map(Number))] : [];
    if (req.body?.files !== undefined && !Array.isArray(req.body.files) ||
        req.body?.folders !== undefined && !Array.isArray(req.body.folders) ||
        req.body?.oneTime !== undefined && typeof req.body.oneTime !== 'boolean') {
      return res.status(400).json({ error: { code: 'INVALID_ITEMS', message: 'Share items or oneTime option are invalid' } });
    }
    if (!fileIds.length && req.body?.fileId !== undefined) fileIds.push(Number(req.body.fileId));
    if (!folderIds.length && req.body?.folderId !== undefined) folderIds.push(Number(req.body.folderId));
    if (!fileIds.length && !folderIds.length || [...fileIds, ...folderIds].some(id => !Number.isSafeInteger(id) || id < 1) || fileIds.length + folderIds.length > 100) {
      return res.status(400).json({ error: { code: 'INVALID_ITEMS', message: 'Select between 1 and 100 valid files or folders' } });
    }
    const files = fileIds.map(id => db.prepare('SELECT id,original_name FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(id, userId));
    const folders = folderIds.map(id => db.prepare('SELECT id,name FROM folders WHERE id=? AND user_id=?').get(id, userId));
    if (files.some(row => !row) || folders.some(row => !row)) return res.status(404).json({ error: { code: 'ITEM_NOT_FOUND', message: 'One or more selected items are unavailable' } });
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password.length > 1024) return res.status(400).json({ error: { code: 'INVALID_PASSWORD', message: 'Share password is too long' } });
    const expiresIn = req.body?.expiresIn == null || req.body.expiresIn === '' ? null : Number(req.body.expiresIn);
    const maxDownloads = req.body?.oneTime ? 1 : (req.body?.maxDownloads == null || req.body.maxDownloads === '' ? null : Number(req.body.maxDownloads));
    if (expiresIn !== null && (!Number.isSafeInteger(expiresIn) || expiresIn < 60 || expiresIn > 31536000)) return res.status(400).json({ error: { code: 'INVALID_EXPIRY', message: 'Expiry must be between 60 seconds and one year' } });
    if (maxDownloads !== null && (!Number.isSafeInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 1000000)) return res.status(400).json({ error: { code: 'INVALID_DOWNLOAD_LIMIT', message: 'Download limit is invalid' } });
    let passwordHash = null;
    try { if (password) passwordHash = await bcrypt.hash(password, 12); }
    catch { return res.status(503).json({ error: { code: 'SHARE_CREATE_FAILED', message: 'Could not create share' } }); }
    const token = createShareToken(db), now = new Date().toISOString();
    const expiresAt = expiresIn === null ? null : new Date(Date.now() + expiresIn * 1000).toISOString();
    try {
      db.transaction(() => {
        for (const file of files) {
          if (!db.prepare('SELECT 1 FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(file.id, userId)) {
            throw Object.assign(new Error('One or more selected files are unavailable'), { status: 404 });
          }
        }
        for (const folder of folders) {
          if (!db.prepare('SELECT 1 FROM folders WHERE id=? AND user_id=?').get(folder.id, userId)) {
            throw Object.assign(new Error('One or more selected folders are unavailable'), { status: 404 });
          }
        }
        let id;
        if (files.length + folders.length === 1 && files.length === 1) {
          const inserted = db.prepare(`INSERT INTO shares(token,file_id,created_by,created_at,expires_at,password_hash,max_downloads,download_count,one_time,revoked_at)
            VALUES(?,?,?,?,?,?,?,0,?,NULL)`).run(token, files[0].id, userId, now, expiresAt, passwordHash, maxDownloads, req.body?.oneTime ? 1 : 0);
          id = Number(inserted.lastInsertRowid);
        } else if (files.length + folders.length === 1) {
          const inserted = db.prepare(`INSERT INTO folder_shares(token,folder_id,created_by,created_at,expires_at,password_hash,max_downloads,download_count,one_time,revoked_at)
            VALUES(?,?,?,?,?,?,?,0,?,NULL)`).run(token, folders[0].id, userId, now, expiresAt, passwordHash, maxDownloads, req.body?.oneTime ? 1 : 0);
          id = Number(inserted.lastInsertRowid);
        } else {
          const info = db.prepare(`INSERT INTO share_bundles(token,user_id,created_at,expires_at,password_hash,max_downloads,download_count,one_time,revoked_at)
            VALUES(?,?,?,?,?,?,0,?,NULL)`).run(token, userId, now, expiresAt, passwordHash, maxDownloads, req.body?.oneTime ? 1 : 0);
          const add = db.prepare('INSERT INTO share_bundle_items(bundle_id,item_type,file_id,folder_id) VALUES(?,?,?,?)');
          for (const file of files) add.run(info.lastInsertRowid, 'file', file.id, null);
          for (const folder of folders) add.run(info.lastInsertRowid, 'folder', null, folder.id);
          id = Number(info.lastInsertRowid);
        }
        recordRequiredAudit(req, { action: 'share.create', targetType: 'share', targetId: String(id), result: 'success' });
        return id;
      }).immediate();
      broadcast?.('shares', userId);
      res.status(201).set('Cache-Control', 'no-store').json({ data: { token, type: files.length + folders.length > 1 ? 'bundle' : files.length ? 'file' : 'folder',
        url: `/s/${token}`, createdAt: now, expiresAt, maxDownloads, oneTime: !!req.body?.oneTime, passwordRequired: !!password,
        items: [...files.map(file => ({ type: 'file', id: file.id, name: file.original_name })), ...folders.map(folder => ({ type: 'folder', id: folder.id, name: folder.name }))] } });
    } catch (error) {
      console.error('[DumpBox v1 shares] Create failed:', error.message);
      const status = error.status || 500;
      res.status(status).json({ error: { code: error.code || (status === 404 ? 'ITEM_NOT_FOUND' : 'SHARE_CREATE_FAILED'), message: status >= 500 ? 'Could not create share' : error.message } });
    }
  });

  app.delete('/api/v1/shares/:token', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id), token = String(req.params.token);
    const now = new Date().toISOString();
    let revokedRows;
    try {
      revokedRows = db.transaction(() => {
        const rows = [
          ['shares', db.prepare('SELECT id FROM shares WHERE token=? AND created_by=? AND revoked_at IS NULL').get(token, userId)],
          ['folder_shares', db.prepare('SELECT id FROM folder_shares WHERE token=? AND created_by=? AND revoked_at IS NULL').get(token, userId)],
          ['share_bundles', db.prepare('SELECT id FROM share_bundles WHERE token=? AND user_id=? AND revoked_at IS NULL').get(token, userId)]
        ].filter(([, row]) => row);
        for (const [table, row] of rows) {
          const changed = db.prepare(`UPDATE ${table} SET revoked_at=? WHERE id=? AND revoked_at IS NULL`).run(now, row.id);
          if (changed.changes !== 1) throw Object.assign(new Error('Share changed during revocation'), { status: 409, code: 'SHARE_CHANGED' });
          recordRequiredAudit(req, { action: 'share.revoke', targetType: 'share', targetId: String(row.id), result: 'success' });
        }
        return rows.map(([, row]) => Number(row.id));
      }).immediate();
    } catch (error) {
      const status = error.status || 503;
      res.status(status).json({ error: { code: error.code || 'SHARE_REVOKE_FAILED', message: status >= 500 ? 'Could not revoke share' : error.message } });
      return;
    }
    if (!revokedRows.length) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Share not found' } });
    broadcast?.('shares', userId);
    res.json({ data: { token, revoked: true, revokedAt: now } });
  });

  app.post('/api/v1/rooms', auth, (req, res) => {
    if (!require('./server-settings').get().dropRoomsEnabled) return res.status(503).json({ error: { code: 'FEATURE_DISABLED', message: 'Drop Rooms are disabled by the administrator' } });
    const hours = Number(req.body?.hours);
    if (![1, 6, 24, 168].includes(hours)) return res.status(400).json({ error: { code: 'INVALID_DURATION', message: 'Room duration must be 1, 6, 24 or 168 hours' } });
    const createdAt = new Date(), expiresAt = new Date(createdAt.getTime() + hours * 60 * 60 * 1000);
    let room = null;
    try {
      room = db.transaction(() => {
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        for (let attempt = 0; attempt < 10; attempt++) {
          const candidate = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
          try {
            const inserted = db.prepare('INSERT INTO drop_rooms(code,created_by,created_at,expires_at) VALUES(?,?,?,?)')
              .run(candidate, req.authPrincipal?.user?.id ?? req.session?.user?.id, createdAt.toISOString(), expiresAt.toISOString());
            const created = { id: Number(inserted.lastInsertRowid), code: candidate };
            if (typeof audit?.record !== 'function') throw new Error('Security audit service is unavailable');
            audit.record(req, { action: 'room.create', targetType: 'room', targetId: String(created.id), result: 'success' });
            return created;
          } catch (error) {
            if (error.code !== 'SQLITE_CONSTRAINT_PRIMARYKEY' && error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
          }
        }
        throw Object.assign(new Error('Could not allocate a room code'), { status: 503 });
      }).immediate();
    } catch (error) {
      console.error('[DumpBox v1 rooms] Create failed:', error.message);
      return res.status(503).json({ error: { code: 'ROOM_CREATE_FAILED', message: 'Could not create a Drop Room' } });
    }
    res.status(201).json({ data: { code: room.code, createdAt: createdAt.toISOString(), expiresAt: expiresAt.toISOString() } });
  });

  app.get('/api/v1/rooms', auth, (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = parseFileCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    if (!require('./server-settings').get().dropRoomsEnabled) return res.status(503).json({ error: { code: 'FEATURE_DISABLED', message: 'Drop Rooms are disabled by the administrator' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    const now = new Date().toISOString();
    const rows = cursor === null
      ? db.prepare(`SELECT r.id,r.code,r.created_at,r.expires_at,
          (SELECT COUNT(*) FROM drop_room_files f WHERE f.room_id=r.id) AS file_count,
          (SELECT COALESCE(SUM(size),0) FROM drop_room_files f WHERE f.room_id=r.id) AS stored_bytes
        FROM drop_rooms r WHERE r.created_by=? AND r.expires_at>? ORDER BY r.id DESC LIMIT ?`).all(userId, now, limit + 1)
      : db.prepare(`SELECT r.id,r.code,r.created_at,r.expires_at,
          (SELECT COUNT(*) FROM drop_room_files f WHERE f.room_id=r.id) AS file_count,
          (SELECT COALESCE(SUM(size),0) FROM drop_room_files f WHERE f.room_id=r.id) AS stored_bytes
        FROM drop_rooms r WHERE r.created_by=? AND r.expires_at>? AND r.id<? ORDER BY r.id DESC LIMIT ?`).all(userId, now, cursor, limit + 1);
    const hasMore = rows.length > limit;
    const data = rows.slice(0, limit).map(row => ({ id: row.id, code: row.code,
      createdAt: row.created_at, expiresAt: row.expires_at,
      fileCount: Number(row.file_count), storedBytes: Number(row.stored_bytes) }));
    res.set('Cache-Control', 'private, no-store').json({ data,
      page: { nextCursor: hasMore ? Buffer.from(String(rows[limit - 1].id)).toString('base64url') : null, hasMore } });
  });

  app.get('/api/v1/rooms/:code', auth.optionalAuth, (req, res) => {
    if (!require('./server-settings').get().dropRoomsEnabled) return res.status(503).json({ error: { code: 'FEATURE_DISABLED', message: 'Drop Rooms are disabled by the administrator' } });
    if (!roomThrottle) return res.status(503).json({ error: { code: 'ROOM_LOOKUP_UNAVAILABLE', message: 'Room lookup protection is unavailable' } });
    const attempt = roomThrottle.check(`room-code:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
    if (attempt.blocked) {
      res.set('Retry-After', String(attempt.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many room-code attempts' } });
    }
    const code = String(req.params.code || '').toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
      roomThrottle.recordFailure(attempt.bucket);
      try { recordRequiredAudit(req, { action: 'room.lookup', targetType: 'room', result: 'failure' }); }
      catch { return res.status(503).json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not record room lookup' } }); }
      return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND', message: 'Room not found' } });
    }
    const room = db.prepare('SELECT id,code,created_by,created_at,expires_at FROM drop_rooms WHERE code=? AND expires_at>?')
      .get(code, new Date().toISOString());
    if (!room) {
      roomThrottle.recordFailure(attempt.bucket);
      try { recordRequiredAudit(req, { action: 'room.lookup', targetType: 'room', result: 'failure' }); }
      catch { return res.status(503).json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not record room lookup' } }); }
      return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND', message: 'Room not found' } });
    }
    roomThrottle.recordSuccess(attempt.bucket);
    const limit = parseLimit(req.query.limit);
    const cursor = parseFileCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    const fileRows = cursor === null
      ? db.prepare(`SELECT id,original_name,size,mime,created_at FROM drop_room_files
          WHERE room_id=? ORDER BY id DESC LIMIT ?`).all(room.id, limit + 1)
      : db.prepare(`SELECT id,original_name,size,mime,created_at FROM drop_room_files
          WHERE room_id=? AND id<? ORDER BY id DESC LIMIT ?`).all(room.id, cursor, limit + 1);
    const hasMore = fileRows.length > limit;
    const visibleFiles = fileRows.slice(0, limit);
    const files = visibleFiles.map(file => ({ id: file.id,
      name: file.original_name, size: Number(file.size), mimeType: file.mime || null, createdAt: file.created_at }));
    const ownerId = Number(req.session?.user?.id ?? req.authPrincipal?.user?.id);
    try { recordRequiredAudit(req, { action: 'room.view', targetType: 'room', targetId: room.id, result: 'success' }); }
    catch { return res.status(503).json({ error: { code: 'AUDIT_UNAVAILABLE', message: 'Could not authorize room metadata' } }); }
    res.set('Cache-Control', 'private, no-store').json({ data: { code: room.code,
      createdAt: room.created_at, expiresAt: room.expires_at, owner: ownerId === Number(room.created_by), files,
      page: { nextCursor: hasMore ? Buffer.from(String(visibleFiles.at(-1).id)).toString('base64url') : null, hasMore } } });
  });

  app.get('/api/v1/search', auth, (req, res) => {
    const query = String(req.query.q || '').trim();
    const limit = parseLimit(req.query.limit);
    const cursor = parseSearchCursor(req.query.cursor);
    if (!query || query.length > 200) return res.status(400).json({ error: { code: 'INVALID_QUERY', message: 'q must be 1 to 200 characters' } });
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    const escaped = query.replace(/[\\%_]/g, ch => `\\${ch}`);
    const pattern = `%${escaped}%`;
    const userId = req.authPrincipal?.user?.id ?? req.session.user.id;
    const base = `WITH results AS (
      SELECT id,original_name AS name,folder,size,mime,created_at,'file' AS kind FROM files
       WHERE user_id=? AND trashed_at IS NULL AND (original_name LIKE ? ESCAPE '\\' OR folder LIKE ? ESCAPE '\\')
      UNION ALL
      SELECT id,name,path AS folder,NULL AS size,NULL AS mime,created_at,'folder' AS kind FROM folders
       WHERE user_id=? AND name LIKE ? ESCAPE '\\'`;
    const cursorSql = cursor ? `) SELECT * FROM results WHERE
      name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND (kind > ? OR (kind=? AND id>?)))` : ') SELECT * FROM results';
    const order = ' ORDER BY name COLLATE NOCASE,kind,id LIMIT ?';
    const params = cursor
      ? [userId, pattern, pattern, userId, pattern, cursor.name, cursor.name, cursor.kind, cursor.kind, cursor.id, limit + 1]
      : [userId, pattern, pattern, userId, pattern, limit + 1];
    const rows = db.prepare(base + cursorSql + order).all(...params);
    const hasMore = rows.length > limit;
    const visible = rows.slice(0, limit).map(row => ({
      id: row.id, kind: row.kind, name: row.name, folderPath: row.folder,
      ...(row.kind === 'file' ? { size: row.size, mimeType: row.mime } : {}), createdAt: row.created_at
    }));
    const tail = visible.at(-1);
    res.json({ data: visible, page: { nextCursor: hasMore && tail ? encodeCursor({ name: tail.name, kind: tail.kind, id: tail.id }) : null, hasMore } });
  });

  app.get('/api/v1/upload-requests', auth, (req, res) => {
    const limit = parseLimit(req.query.limit);
    const cursor = parseFileCursor(req.query.cursor);
    if (limit === null) return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'limit must be an integer from 1 to 200' } });
    if (Number.isNaN(cursor)) return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'cursor is malformed' } });
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    let rows;
    try {
      rows = db.transaction(() => {
        const page = cursor === null
          ? db.prepare(`SELECT id,token,created_at,expires_at,password_hash,revoked_at FROM upload_requests
            WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(userId, limit + 1)
          : db.prepare(`SELECT id,token,created_at,expires_at,password_hash,revoked_at FROM upload_requests
            WHERE user_id=? AND id<? ORDER BY id DESC LIMIT ?`).all(userId, cursor, limit + 1);
        recordRequiredAudit(req, { action: 'upload_request.list', targetType: 'upload_request', result: 'success' });
        return page;
      }).immediate();
    } catch (error) {
      const status = error.status || 503;
      return res.status(status).set('Cache-Control', 'no-store').json({ error: {
        code: error.code || (status === 503 ? 'AUDIT_UNAVAILABLE' : 'UPLOAD_REQUEST_LIST_FAILED'),
        message: 'Could not load upload links'
      } });
    }
    const hasMore = rows.length > limit;
    const visible = rows.slice(0, limit);
    const prefix = req.originalUrl.startsWith('/dumpbox/') ? '/dumpbox' : '';
    const data = visible.map(row => ({ id: row.id, token: row.token,
      url: `${prefix}/request/${row.token}`, createdAt: row.created_at,
      expiresAt: row.expires_at, passwordRequired: !!row.password_hash, revoked: !!row.revoked_at }));
    res.set('Cache-Control', 'private, no-store').json({ data,
      page: { nextCursor: hasMore ? Buffer.from(String(visible.at(-1).id)).toString('base64url') : null, hasMore } });
  });

  app.post('/api/v1/upload-requests', auth, async (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const request = await uploadRequestService.create({ req, userId,
        expiresInHours: req.body?.expiresInHours ?? 24,
        password: typeof req.body?.password === 'string' ? req.body.password : '' });
      broadcast?.('files', userId);
      const prefix = req.originalUrl.startsWith('/dumpbox/') ? '/dumpbox' : '';
      res.status(201).set('Cache-Control', 'private, no-store').json({ data: {
        ...request, url: `${prefix}/request/${request.token}`
      } });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[DumpBox v1 upload requests] Create failed:', error.message);
      res.status(status).json({ error: {
        code: status < 500 ? error.code || 'INVALID_UPLOAD_REQUEST' : 'UPLOAD_REQUEST_CREATE_FAILED',
        message: status < 500 ? error.message : 'Could not create upload link'
      } });
    }
  });

  app.delete('/api/v1/upload-requests/:id', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    try {
      const revoked = uploadRequestService.revoke({ req, userId, id: req.params.id });
      if (!revoked) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Upload link not found' } });
      broadcast?.('files', userId);
      res.set('Cache-Control', 'private, no-store').json({ data: { revoked: true } });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[DumpBox v1 upload requests] Revoke failed:', error.message);
      res.status(status).json({ error: {
        code: status < 500 ? error.code || 'INVALID_UPLOAD_REQUEST' : 'UPLOAD_REQUEST_REVOKE_FAILED',
        message: status < 500 ? error.message : 'Could not revoke upload link'
      } });
    }
  });

  app.get('/api/v1/storage/capabilities', auth, (req, res) => {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Login required' } });
    }
    const account = db.prepare('SELECT quota_bytes FROM users WHERE id=? AND enabled=1').get(userId);
    if (!account) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    const totals = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN trashed_at IS NULL THEN size ELSE 0 END),0) AS active_bytes,
      COALESCE(SUM(CASE WHEN trashed_at IS NOT NULL THEN size ELSE 0 END),0) AS trash_bytes
      FROM files WHERE user_id=?`).get(userId);
    const reserved = db.prepare(`SELECT COALESCE(SUM(bytes),0) AS bytes
      FROM quota_reservations WHERE user_id=? AND expires_at>?`).get(userId, Date.now()).bytes;
    const providerUsedBytes = Number(db.prepare('SELECT COALESCE(SUM(size),0) AS bytes FROM storage_provider_usage WHERE user_id=?').get(userId).bytes);
    const quotaBytes = Number(account.quota_bytes);
    const usedBytes = Number(totals.active_bytes) + providerUsedBytes;
    const reservedBytes = Number(reserved);
    const settings = require('./server-settings').get();
    res.json({ data: {
      quota: {
        usedBytes,
        providerUsedBytes,
        trashBytes: Number(totals.trash_bytes),
        reservedBytes,
        quotaBytes,
        availableBytes: Math.max(0, quotaBytes - usedBytes - reservedBytes)
      },
      limits: { maxUploadBytes },
      capabilities: {
        upload: true, download: true, fileSearch: true, folderOperations: true,
        publicSharing: true, dropRooms: !!settings.dropRoomsEnabled,
        localDropSignalling: !!settings.localDropEnabled,
        webdav: !!settings.webdavEnabled,
        resumableUploads: true, multiRootUserStorage: false
      }
    } });
  });

  require('./admin-runtime').mountAdminRuntimeV1({ app, admin, hostPort, audit });

  const legacy = (req, res, next) => {
    const legacyUrl = req.url || req.originalUrl;
    if (!legacyUrl.startsWith('/api/v1/')) return next();
    const path = new URL(legacyUrl, 'http://localhost').pathname;
    if (req.method === 'POST' && path === '/api/v1/auth/login') {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body?.ok === true && body.user) return sendJson({ data: { user: body.user } });
        if (body?.error) return sendJson({ error: {
          code: res.statusCode === 429 ? 'TOO_MANY_ATTEMPTS'
            : res.statusCode === 401 ? 'INVALID_CREDENTIALS' : 'LOGIN_FAILED',
          message: String(body.error)
        } });
        return sendJson(body);
      };
      return next();
    }
    const adminSessionsPath = /^\/api\/v1\/admin\/users\/\d+\/sessions(?:\/[A-Za-z0-9_-]{43})?$/.test(path);
    if (adminSessionsPath && ['GET', 'DELETE'].includes(req.method)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (req.method === 'GET' && Array.isArray(body?.sessions)) return sendJson({ data: body.sessions });
        if (req.method === 'DELETE' && body?.ok === true) return sendJson({ data: { revoked: true } });
        if (typeof body?.error === 'string') return sendJson({ error: {
          code: res.statusCode === 403 ? 'FORBIDDEN'
            : res.statusCode === 404 ? 'NOT_FOUND'
              : res.statusCode === 400 ? 'INVALID_SESSION_REQUEST'
                : res.statusCode === 503 ? (req.method === 'GET' ? 'AUDIT_UNAVAILABLE' : 'SESSION_REVOKE_FAILED')
                  : 'ADMIN_SESSION_OPERATION_FAILED',
          message: body.error
        } });
        return sendJson(body);
      };
    }
    if (['GET', 'HEAD'].includes(req.method) && /^\/api\/v1\/public\/shares\/[A-Za-z0-9_-]{20,100}$/.test(path)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body?.share) return sendJson({ data: body.share });
        if (body?.error) return sendJson({ error: { code: 'SHARE_UNAVAILABLE', message: String(body.error) } });
        return sendJson(body);
      };
    }
    if (['GET', 'POST', 'HEAD'].includes(req.method) &&
        /^\/api\/v1\/public\/shares\/[A-Za-z0-9_-]{20,100}\/(?:preview|download|content)$/.test(path)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (typeof body?.error === 'string') {
          const status = res.statusCode;
          const code = status === 401 ? 'PASSWORD_REQUIRED_OR_INVALID'
            : status === 403 ? 'FORBIDDEN'
              : status === 404 ? 'SHARE_NOT_FOUND'
                : status === 410 ? 'SHARE_UNAVAILABLE'
                  : status === 413 ? 'SHARE_LIMIT_EXCEEDED'
                    : status === 429 ? 'TOO_MANY_ATTEMPTS'
                      : status === 503 ? 'AUDIT_UNAVAILABLE'
                        : status === 400 ? 'PREVIEW_UNAVAILABLE' : 'SHARE_OPERATION_FAILED';
          return sendJson({ error: { code, message: body.error } });
        }
        return sendJson(body);
      };
    }
    if (req.method === 'DELETE' && /^\/api\/v1\/admin\/users\/\d+\/sessions\/[A-Za-z0-9_-]{43}$/.test(path)) return next();
    if (req.method === 'GET' && /^\/api\/v1\/admin\/users\/\d+\/sessions$/.test(path)) return next();
    const folderMutation = /^\/api\/v1\/folders\/(\d+)(?:\/(rename|move|copy))?$/.exec(path);
    if (folderMutation && (req.method === 'DELETE' || (req.method === 'POST' && folderMutation[2]))) {
      const operation = req.method === 'DELETE' ? 'delete' : folderMutation[2];
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body?.ok === true) {
          if (operation === 'delete') return sendJson({ data: {
            deleted: true,
            ...(body.recursive === true ? { recursive: true, cleanupPending: Number(body.cleanupPending || 0) } : {})
          } });
          if (operation === 'rename') return sendJson({ data: { name: body.name, path: body.path } });
          if (operation === 'copy') {
            const copied = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get(
              body.path, Number(req.authPrincipal?.user?.id ?? req.session?.user?.id));
            return sendJson({ data: { id: copied?.id ?? null, name: body.name, path: body.path } });
          }
          return sendJson({ data: { path: body.path } });
        }
        if (typeof body?.error === 'string') {
          const code = body.code || (res.statusCode === 404 ? 'NOT_FOUND'
            : res.statusCode === 409 ? 'CONFLICT'
              : res.statusCode === 413 ? 'QUOTA_EXCEEDED'
                : res.statusCode === 503 ? 'AUDIT_UNAVAILABLE'
                  : res.statusCode === 400 ? 'INVALID_FOLDER_OPERATION' : 'FOLDER_OPERATION_FAILED');
          return sendJson({ error: { code, message: body.error,
            ...(body.activeShares !== undefined ? { details: { activeShares: body.activeShares } } : {}) } });
        }
        return sendJson(body);
      };
      return next();
    }
    if (req.method === 'POST' && path === '/api/v1/admin/restore') {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body?.error) return sendJson({ error: {
          code: typeof body.code === 'string' ? body.code : res.statusCode === 503 ? 'RESTORE_RESTART_UNAVAILABLE' : 'RESTORE_REJECTED',
          message: String(body.error)
        } });
        return sendJson({ data: body });
      };
      return next();
    }
    if (req.method === 'GET' && path === '/api/v1/admin/backup') {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body?.error) return sendJson({ error: {
          code: typeof body.code === 'string' ? body.code : res.statusCode === 503 ? 'AUDIT_UNAVAILABLE' : 'BACKUP_FAILED',
          message: String(body.error)
        } });
        return sendJson({ data: body });
      };
      return next();
    }
    if (req.method === 'DELETE' && /^\/api\/v1\/rooms\/[A-HJ-NP-Z2-9]{6}(?:\/files\/\d+)?$/.test(path)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body?.ok === true) return sendJson({ data: body });
        if (body?.error) return sendJson({ error: {
          code: res.statusCode === 401 ? 'UNAUTHENTICATED' : res.statusCode === 403 ? 'FORBIDDEN'
            : res.statusCode === 404 ? 'NOT_FOUND' : res.statusCode === 410 ? 'GONE'
              : res.statusCode === 409 ? 'CONFLICT' : 'ROOM_OPERATION_FAILED',
          message: String(body.error)
        } });
        return sendJson(body);
      };
      return next();
    }
    if (/^\/api\/v1\/webdav\/credentials(?:\/\d+)?$/.test(path) && ['GET', 'POST', 'DELETE'].includes(req.method)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (req.method === 'GET' && Array.isArray(body?.credentials)) {
          return sendJson({ data: body.credentials.map(item => ({ id: item.id, label: item.label,
            createdAt: item.created_at, revokedAt: item.revoked_at })) });
        }
        if (req.method === 'POST' && typeof body?.token === 'string') {
          return sendJson({ data: { token: body.token, username: body.username, label: body.label, warning: body.warning } });
        }
        if (req.method === 'DELETE' && body?.ok === true) return sendJson({ data: { revoked: true } });
        if (body?.error) return sendJson({ error: {
          code: body.code || (res.statusCode === 403 ? 'BROWSER_SESSION_REQUIRED'
            : res.statusCode === 404 ? 'NOT_FOUND' : res.statusCode === 400 ? 'INVALID_CREDENTIAL_REQUEST' : 'WEBDAV_CREDENTIAL_FAILED'),
          message: String(body.error)
        } });
        return sendJson(body);
      };
      return next();
    }
    if (/^\/api\/v1\/local\/(config|create|join|signal|poll|leave)$/.test(path)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (typeof body?.error === 'string') {
          const code = res.statusCode === 400 ? 'INVALID_REQUEST'
            : res.statusCode === 403 ? 'INVALID_LOCALDROP_SESSION'
              : res.statusCode === 404 ? 'LOCALDROP_ROOM_UNAVAILABLE'
                : res.statusCode === 429 ? 'TOO_MANY_ATTEMPTS'
                  : res.statusCode === 503 ? 'LOCALDROP_UNAVAILABLE' : 'LOCALDROP_FAILED';
          return sendJson({ error: { code, message: body.error } });
        }
        return sendJson({ data: body });
      };
    }
    if (/^\/api\/v1\/upload-requests(?:\/\d+)?$/.test(path) && ['GET', 'POST', 'DELETE'].includes(req.method)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (req.method === 'GET' && Array.isArray(body?.requests)) return sendJson({ data: body.requests });
        if (req.method === 'POST' && body?.request) return sendJson({ data: { ...body.request, url: body.url } });
        if (req.method === 'DELETE' && body?.ok === true) return sendJson({ data: { revoked: true } });
        if (typeof body?.error === 'string') return sendJson({ error: {
          code: res.statusCode === 403 ? 'FORBIDDEN' : res.statusCode === 404 ? 'NOT_FOUND'
            : res.statusCode === 400 ? 'INVALID_UPLOAD_REQUEST' : 'UPLOAD_REQUEST_FAILED',
          message: body.error
        } });
        return sendJson(body);
      };
    }
    if (/^\/api\/v1\/public\/upload-requests\/[A-Za-z0-9_-]{40,60}(?:\/files)?$/.test(path)) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (typeof body?.error === 'string') return sendJson({ error: {
          code: res.statusCode === 401 ? 'PASSWORD_REQUIRED_OR_INVALID'
            : res.statusCode === 403 ? 'FORBIDDEN' : res.statusCode === 404 ? 'NOT_FOUND'
              : res.statusCode === 410 ? 'LINK_EXPIRED' : res.statusCode === 413 ? 'UPLOAD_LIMIT_EXCEEDED'
                : res.statusCode === 429 ? 'TOO_MANY_ATTEMPTS' : 'UPLOAD_FAILED',
          message: body.error
        } });
        return sendJson({ data: body });
      };
    }
    const noteCompatibility = supportsNoteV1Route(req.method, path);
    const publicNotePath = /^\/api\/v1\/public\/note\/[A-Za-z0-9_-]{20,100}(?:\/(?:open|file\/\d+|export\/(?:md|txt|html|docx)))?$/.test(path);
    const publicNote = publicNotePath && (
      (['GET', 'HEAD'].includes(req.method) && !path.endsWith('/open')) ||
      (req.method === 'POST' && path.endsWith('/open'))
    );
    const publicShare = /^\/api\/v1\/public\/shares\/[A-Za-z0-9_-]{20,100}(?:\/(?:preview|download|content))?$/.test(path) &&
      ['GET', 'HEAD', 'POST'].includes(req.method);
    if (publicShare) {
      const sendJson = res.json.bind(res);
      res.set('Cache-Control', 'no-store');
      res.json = body => {
        if (typeof body?.error === 'string') {
          const status = res.statusCode;
          const code = status === 401 ? 'PASSWORD_REQUIRED_OR_INVALID'
            : status === 400 ? 'INVALID_SHARE_REQUEST'
              : status === 404 ? 'NOT_FOUND' : status === 410 ? 'SHARE_UNAVAILABLE'
                : status === 429 ? 'TOO_MANY_ATTEMPTS' : status === 503 ? 'AUDIT_UNAVAILABLE'
                  : 'SHARE_OPERATION_FAILED';
          return sendJson({ error: { code, message: body.error } });
        }
        if (body?.share) return sendJson({ data: body.share });
        return sendJson(body);
      };
      return next();
    }
    const publicRoomStream = /^\/api\/v1\/rooms\/[A-HJ-NP-Z2-9]{6}(?:\/upload|\/files\/\d+\/(?:download|preview))$/.test(path) &&
      ['GET', 'POST'].includes(req.method);
    if (publicRoomStream) {
      const sendJson = res.json.bind(res);
      res.set('Cache-Control', 'no-store');
      res.json = body => {
        if (typeof body?.error === 'string') {
          const status = res.statusCode;
          const code = status === 400 ? 'INVALID_ROOM_REQUEST'
            : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN'
              : status === 404 ? 'ROOM_NOT_FOUND' : status === 410 ? 'ROOM_EXPIRED'
                : status === 413 ? 'ROOM_UPLOAD_LIMIT' : status === 429 ? 'TOO_MANY_ATTEMPTS'
                  : status === 503 ? 'ROOM_UNAVAILABLE' : 'ROOM_OPERATION_FAILED';
          return sendJson({ error: { code, message: body.error } });
        }
        if (body?.ok === true) {
          const { ok, ...data } = body;
          return sendJson({ data });
        }
        return sendJson(body);
      };
      return next();
    }
    if (noteCompatibility || publicNote) {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (body && typeof body.error === 'string') {
          const status = res.statusCode;
          const code = status === 401 ? (path.endsWith('/open') ? 'PASSWORD_REQUIRED_OR_INVALID' : 'UNAUTHENTICATED')
            : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND'
              : status === 409 ? 'CONFLICT' : status === 410 ? 'NOTE_UNAVAILABLE'
                : status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 429 ? 'TOO_MANY_ATTEMPTS'
                  : status === 503 ? 'AUDIT_UNAVAILABLE' : status === 400 ? 'INVALID_NOTE_REQUEST'
                    : 'NOTE_OPERATION_FAILED';
          return sendJson({ error: { code: typeof body.code === 'string' ? body.code.toUpperCase() : code, message: body.error,
            ...(body.current ? { details: { current: body.current } } : {}) } });
        }
        return sendJson({ data: body });
      };
    }
    const publicUploadRequest = /^\/api\/v1\/public\/upload-requests\/[A-Za-z0-9_-]{40,60}(?:\/files)?$/.test(path) &&
      ['GET', 'POST'].includes(req.method);
    if (publicUploadRequest) return next();
    if (/^\/api\/v1\/local\/(?:config|create|join|signal|poll|leave)$/.test(path)) return next();
    if (req.method === 'GET' && path === '/api/v1/storage') {
      const sendJson = res.json.bind(res);
      res.json = body => body?.error
        ? sendJson({ error: { code: res.statusCode === 401 ? 'UNAUTHENTICATED'
          : res.statusCode === 403 ? 'FORBIDDEN'
            : res.statusCode === 429 ? 'TOO_MANY_ATTEMPTS' : 'STORAGE_UNAVAILABLE', message: String(body.error) } })
        : sendJson({ data: body });
      return next();
    }
    let target;
    if (publicNote) target = path.replace(/^\/api\/v1/, '/api');
    else if (noteCompatibility) target = path.replace(/^\/api\/v1/, '/api');
    else if (/^\/api\/v1\/local-files(\/|$)/.test(path)) target = path.replace(/^\/api\/v1/, '/api');
    if (!target) return res.status(404).json({ error: { code: 'UNSUPPORTED_RESOURCE', message: 'This resource is not implemented in API v1' } });
    const queryAt = legacyUrl.indexOf('?');
    req.apiV1Legacy = true;
    req.url = target + (queryAt >= 0 ? legacyUrl.slice(queryAt) : '');
    next();
  };
  app.use(legacy);
};

function pathIsValid(value) {
  const path = require('node:path');
  return typeof value === 'string' && path.isAbsolute(value) && value.length <= 4096 && !value.includes('\0');
}
