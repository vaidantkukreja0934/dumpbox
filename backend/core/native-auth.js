'use strict';

const crypto = require('node:crypto');

const ACCESS_TTL_MS = 10 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const randomToken = prefix => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');
const publicSession = row => ({
  id: row.id, deviceName: row.device_name, createdAt: row.created_at,
  lastUsedAt: row.last_used_at, refreshExpiresAt: row.refresh_expires_at,
  revokedAt: row.revoked_at
});

function mountNativeAuth({ app, db, bcrypt, throttle, audit, dummyHash }) {
  const noStore = res => res.set({ 'Cache-Control': 'no-store', 'X-DumpBox-API-Version': '1' });
  const fail = (res, status, code, message) => res.status(status).set({ 'Cache-Control': 'no-store', 'X-DumpBox-API-Version': '1' })
    .json({ error: { code, message } });
  const loginIdentity = req => `native-login:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
  app.get('/api/v1/native/meta', (_req, res) => noStore(res).json({
    data: { product: 'DumpBox', protocol: 'native-session-v1', secureTransportRequired: true }
  }));

  app.post('/api/v1/native/login', async (req, res) => {
    const identity = loginIdentity(req), blocked = throttle?.check(identity);
    if (blocked?.blocked) {
      res.set('Retry-After', String(blocked.retryAfterSeconds));
      return fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts. Try again later.');
    }
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const account = /^[A-Za-z0-9_.-]{3,32}$/.test(username)
      ? db.prepare('SELECT id,username,password,role,enabled FROM users WHERE username=?').get(username)
      : null;
    let matches = false;
    try { matches = await bcrypt.compare(password.length <= 1024 ? password : '', account?.password || dummyHash); }
    catch (error) { console.error('[DumpBox native auth] Password verification unavailable:', String(error.message || error).slice(0, 120)); }
    if (!account || !account.enabled || !matches || password.length > 1024) {
      if (blocked?.bucket) throttle?.recordFailure(blocked.bucket);
      try { audit?.record(req, { action: 'native.auth.login', targetType: 'account', result: 'failure' }); } catch {}
      return fail(res, 401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }
    throttle?.recordSuccess(blocked?.bucket);
    const now = Date.now(), id = crypto.randomUUID(), refreshExpiresAt = now + REFRESH_TTL_MS;
    const deviceName = String(req.body?.deviceName || 'DumpBox device').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'DumpBox device';
    const access = randomToken('dbx_nat_access_'), refresh = randomToken('dbx_nat_refresh_');
    const accessHash = hashToken(access), refreshHash = hashToken(refresh);
    try {
      db.transaction(() => {
        db.prepare(`INSERT INTO native_sessions(id,user_id,device_name,access_token_hash,access_expires_at,refresh_expires_at,created_at,last_used_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(id, account.id, deviceName, accessHash, now + ACCESS_TTL_MS, refreshExpiresAt, now, now);
        db.prepare('INSERT INTO native_refresh_tokens(token_hash,session_id,created_at) VALUES(?,?,?)').run(refreshHash, id, now);
        audit?.record(req, { actorUserId: account.id, action: 'native.auth.login', targetType: 'native_session', targetId: id, result: 'success' });
      }).immediate();
    } catch (error) {
      console.error('[DumpBox native auth] Session creation failed:', String(error.message || error).slice(0, 160));
      return fail(res, 503, 'NATIVE_AUTH_UNAVAILABLE', 'Could not start a native session');
    }
    return noStore(res).json({ data: {
      accessToken: access, refreshToken: refresh, tokenType: 'Bearer', expiresIn: ACCESS_TTL_MS / 1000,
      refreshExpiresAt, user: { id: account.id, username: account.username, role: account.role }
    } });
  });

  app.post('/api/v1/native/refresh', (req, res) => {
    const token = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '';
    if (!/^dbx_nat_refresh_[A-Za-z0-9_-]{43}$/.test(token)) return fail(res, 401, 'INVALID_REFRESH_TOKEN', 'Sign in again to continue');
    const now = Date.now(), tokenHash = hashToken(token);
    try {
      const result = db.transaction(() => {
        const tokenRow = db.prepare(`SELECT t.session_id,t.consumed_at,s.user_id,s.refresh_expires_at,s.revoked_at,
          u.username,u.role,u.enabled FROM native_refresh_tokens t
          JOIN native_sessions s ON s.id=t.session_id JOIN users u ON u.id=s.user_id WHERE t.token_hash=?`).get(tokenHash);
        if (!tokenRow) return { error: 'invalid' };
        if (tokenRow.consumed_at !== null) {
          db.prepare('UPDATE native_sessions SET revoked_at=COALESCE(revoked_at,?),access_token_hash=? WHERE id=?')
            .run(now, `revoked:${crypto.randomUUID()}`, tokenRow.session_id);
          try { audit?.record(req, { actorUserId: tokenRow.user_id, action: 'native.auth.refresh_reuse', targetType: 'native_session', targetId: tokenRow.session_id, result: 'failure' }); }
          catch (error) { console.error('[DumpBox native auth] Refresh-reuse audit unavailable after revocation:', String(error.message || error).slice(0, 120)); }
          return { error: 'reuse' };
        }
        if (tokenRow.revoked_at !== null || !tokenRow.enabled || tokenRow.refresh_expires_at <= now) return { error: 'invalid' };
        const access = randomToken('dbx_nat_access_'), refresh = randomToken('dbx_nat_refresh_');
        const accessHash = hashToken(access), nextHash = hashToken(refresh);
        db.prepare(`INSERT INTO native_refresh_tokens(token_hash,session_id,created_at) VALUES(?,?,?)`)
          .run(nextHash, tokenRow.session_id, now);
        const consumed = db.prepare(`UPDATE native_refresh_tokens SET consumed_at=?,replaced_by_hash=?
          WHERE token_hash=? AND consumed_at IS NULL`).run(now, nextHash, tokenHash);
        if (consumed.changes !== 1) return { error: 'reuse' };
        db.prepare(`UPDATE native_sessions SET access_token_hash=?,access_expires_at=?,last_used_at=? WHERE id=?`)
          .run(accessHash, now + ACCESS_TTL_MS, now, tokenRow.session_id);
        audit?.record(req, { actorUserId: tokenRow.user_id, action: 'native.auth.refresh', targetType: 'native_session', targetId: tokenRow.session_id, result: 'success' });
        return { access, refresh, sessionId: tokenRow.session_id, user: { id: tokenRow.user_id, username: tokenRow.username, role: tokenRow.role }, refreshExpiresAt: tokenRow.refresh_expires_at };
      }).immediate();
      if (result.error) return fail(res, 401, result.error === 'reuse' ? 'REFRESH_TOKEN_REUSED' : 'INVALID_REFRESH_TOKEN', 'Sign in again to continue');
      return noStore(res).json({ data: {
        accessToken: result.access, refreshToken: result.refresh, tokenType: 'Bearer', expiresIn: ACCESS_TTL_MS / 1000,
        refreshExpiresAt: result.refreshExpiresAt, user: result.user
      } });
    } catch (error) {
      console.error('[DumpBox native auth] Refresh failed:', String(error.message || error).slice(0, 160));
      return fail(res, 503, 'NATIVE_AUTH_UNAVAILABLE', 'Could not refresh the native session');
    }
  });

  // Router wiring is added by the caller after the application's auth middleware exists.
  function mountSessionRoutes(auth, admin) {
    app.post('/api/v1/native/logout', auth, (req, res) => {
      if (req.authPrincipal?.type !== 'native') return fail(res, 403, 'NATIVE_SESSION_REQUIRED', 'Native session required');
      const now = Date.now();
      db.transaction(() => {
        db.prepare('UPDATE native_sessions SET revoked_at=COALESCE(revoked_at,?),access_token_hash=? WHERE id=?')
          .run(now, `revoked:${crypto.randomUUID()}`, req.authPrincipal.deviceId);
        db.prepare('DELETE FROM native_refresh_tokens WHERE session_id=?').run(req.authPrincipal.deviceId);
        audit?.record(req, { action: 'native.auth.logout', targetType: 'native_session', targetId: req.authPrincipal.deviceId, result: 'success' });
      }).immediate();
      return noStore(res).json({ data: { loggedOut: true } });
    });
    app.get('/api/v1/native/sessions', auth, (req, res) => {
      if (req.authPrincipal?.type !== 'native') return fail(res, 403, 'NATIVE_SESSION_REQUIRED', 'Native session required');
      const rows = db.prepare(`SELECT id,device_name,created_at,last_used_at,refresh_expires_at,revoked_at
        FROM native_sessions WHERE user_id=? ORDER BY created_at DESC`).all(req.authPrincipal.user.id);
      return noStore(res).json({ data: rows.map(publicSession) });
    });
    app.delete('/api/v1/native/sessions/:id', auth, (req, res) => {
      if (req.authPrincipal?.type !== 'native') return fail(res, 403, 'NATIVE_SESSION_REQUIRED', 'Native session required');
      const changed = db.transaction(() => {
        const result = db.prepare(`UPDATE native_sessions SET revoked_at=COALESCE(revoked_at,?),access_token_hash=?
          WHERE id=? AND user_id=? AND revoked_at IS NULL`).run(Date.now(), `revoked:${crypto.randomUUID()}`, req.params.id, req.authPrincipal.user.id).changes;
        if (!result) return false;
        db.prepare('DELETE FROM native_refresh_tokens WHERE session_id=?').run(req.params.id);
        audit?.record(req, { action: 'native.auth.session_revoke', targetType: 'native_session', targetId: req.params.id, result: 'success' });
        return true;
      }).immediate();
      if (!changed) return fail(res, 404, 'NATIVE_SESSION_NOT_FOUND', 'Native session not found');
      return noStore(res).json({ data: { revoked: true } });
    });
    app.get('/api/v1/admin/users/:id/native-sessions', admin, (req, res) => {
      const userId = Number(req.params.id);
      if (!Number.isSafeInteger(userId) || userId < 1) return fail(res, 400, 'INVALID_USER_ID', 'Invalid user id');
      const rows = db.prepare(`SELECT id,device_name,created_at,last_used_at,refresh_expires_at,revoked_at
        FROM native_sessions WHERE user_id=? ORDER BY created_at DESC`).all(userId);
      return noStore(res).json({ data: rows.map(publicSession) });
    });
    app.delete('/api/v1/admin/users/:id/native-sessions/:sessionId', admin, (req, res) => {
      const userId = Number(req.params.id), now = Date.now();
      if (!Number.isSafeInteger(userId) || userId < 1) return fail(res, 400, 'INVALID_USER_ID', 'Invalid user id');
      const changed = db.transaction(() => {
        const result = db.prepare(`UPDATE native_sessions SET revoked_at=COALESCE(revoked_at,?),access_token_hash=?
          WHERE id=? AND user_id=? AND revoked_at IS NULL`).run(now, `revoked:${crypto.randomUUID()}`, req.params.sessionId, userId).changes;
        if (!result) return false;
        db.prepare('DELETE FROM native_refresh_tokens WHERE session_id=?').run(req.params.sessionId);
        audit?.record(req, { action: 'admin.native_session.revoke', targetType: 'native_session', targetId: req.params.sessionId, result: 'success' });
        return true;
      }).immediate();
      if (!changed) return fail(res, 404, 'NATIVE_SESSION_NOT_FOUND', 'Native session not found');
      return noStore(res).json({ data: { revoked: true } });
    });
  }

  return { mountSessionRoutes };
}

module.exports = { mountNativeAuth, ACCESS_TTL_MS, REFRESH_TTL_MS, hashToken };
