const session = require('express-session');

// Project-owned session store: same schema and semantics as the former
// better-sqlite3-session-store dependency, without its GPL-3.0-only obligation.
const ONE_DAY_MS = 86400000;
const SESSION_SCHEMA = "CREATE TABLE IF NOT EXISTS sessions (sid TEXT NOT NULL PRIMARY KEY, sess JSON NOT NULL, expire TEXT NOT NULL)";
class SQLiteStore extends session.Store {
  constructor(options = {}) {
    super(options);
    if (!options.client) throw new Error('A client must be directly provided to SqliteStore');
    this.expired = {
      clear: options.expired?.clear !== false,
      intervalMs: options.expired?.intervalMs || 900000
    };
    this.client = options.client;
    this.client.exec(SESSION_SCHEMA);
    if (this.expired.clear) this.startInterval();
  }
  startInterval() {
    if (this.expiryTimer) return;
    this.expiryTimer = setInterval(() => this.clearExpiredSessions(), this.expired.intervalMs);
    this.expiryTimer.unref?.();
  }
  clearExpiredSessions() {
    try {
      this.client.prepare("DELETE FROM sessions WHERE datetime('now') > datetime(expire)").run();
    } catch { /* Best-effort cleanup must never destabilize shutdown. */ }
  }
  set(sid, sess, cb = () => {}) {
    try {
      const age = sess.cookie?.maxAge || ONE_DAY_MS;
      const expire = new Date(Date.now() + age).toISOString();
      const res = this.client.prepare('INSERT OR REPLACE INTO sessions VALUES (@sid,@sess,@expire)').run({ sid, sess: JSON.stringify(sess), expire });
      cb(null, res);
    } catch (err) { cb(err); }
  }
  get(sid, cb = () => {}) {
    try {
      const row = this.client.prepare("SELECT sess FROM sessions WHERE sid=@sid AND datetime('now') < datetime(expire)").get({ sid });
      cb(null, row?.sess ? JSON.parse(row.sess) : null);
    } catch (err) { cb(err); }
  }
  destroy(sid, cb = () => {}) {
    try { cb(null, this.client.prepare('DELETE FROM sessions WHERE sid=?').run(sid)); }
    catch (err) { cb(err); }
  }
  length(cb = () => {}) {
    try { cb(null, this.client.prepare('SELECT COUNT(*) AS count FROM sessions').get().count); }
    catch (err) { cb(err); }
  }
  clear(cb = () => {}) {
    try { cb(null, this.client.prepare('DELETE FROM sessions').run()); }
    catch (err) { cb(err); }
  }
  touch(sid, sess, cb = () => {}) {
    try {
      const expire = sess?.cookie?.expires ? new Date(sess.cookie.expires).toISOString() : new Date(Date.now() + ONE_DAY_MS).toISOString();
      cb(null, this.client.prepare("UPDATE sessions SET expire=@expire WHERE sid=@sid AND datetime('now') < datetime(expire)").run({ sid, expire }));
    } catch (err) { cb(err); }
  }
  all(cb = () => {}) {
    try { cb(null, this.client.prepare('SELECT * FROM sessions').all()); }
    catch (err) { cb(err); }
  }
}
const sessionStores = new Set();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeScopes, permitsDeviceRequest } = require('./device-scopes');

// v1 API requests carry a machine-readable envelope: { error: { code, message } }.
// Legacy handlers keep the historic plain-string error shape. Use originalUrl
// because adapter-translated requests rewrite req.url/req.path to legacy paths.
function isV1Request(req) {
  return String(req.originalUrl || req.url || '').startsWith('/api/v1');
}

function authError(res, req, status, message, code) {
  if (isV1Request(req)) {
    return res.status(status).json({ error: { code: code || 'UNAUTHENTICATED', message } });
  }
  return res.status(status).json({ error: message });
}

const PLACEHOLDER_SECRET_PATTERN = /^(?:change(?:this|me)|changeme|replace(?:with|me)|yoursecret|examplesecret|placeholder|secrethere|putasecret)/i;

function secretHasShortPeriod(value) {
  // Reject strings made of a short repeated block ("AAAA...", "abcabc...").
  for (let period = 1; period <= Math.floor(value.length / 3); period++) {
    if (value.length % period !== 0) continue;
    const block = value.slice(0, period);
    let repeats = true;
    for (let at = period; at < value.length; at += period) {
      if (value.slice(at, at + period) !== block) { repeats = false; break; }
    }
    if (repeats) return true;
  }
  return false;
}

function isValidConfiguredSessionSecret(value, { allowLowDiversity = false } = {}) {
  const configured = String(value || '').trim();
  if (configured.length < 32) return false;
  if (PLACEHOLDER_SECRET_PATTERN.test(configured.replace(/[-_ ]/g, ''))) return false;
  if (/^(?:secret|password|changeme|placeholder)$/i.test(configured)) return false;
  const counts = new Map();
  for (const character of configured) counts.set(character, (counts.get(character) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / configured.length;
    entropy -= probability * Math.log2(probability);
  }
  // Random 48-byte secrets (the documented workflow) score far above these
  // bounds; trivial repeated/predictable strings do not.
  if (!allowLowDiversity && (counts.size < 6 || entropy < 2.5 || secretHasShortPeriod(configured))) return false;
  return true;
}

function getSessionSecret(){
  const configured = String(process.env.DUMPBOX_SESSION_SECRET || '').trim();
  if (configured) {
    // Disposable fixtures may use deliberately low-diversity secrets; real
    // deployments must use a high-entropy value from the documented workflow.
    if (!isValidConfiguredSessionSecret(configured, {
      allowLowDiversity: process.env.DUMPBOX_TEST_FIXTURE === '1'
    })) {
      const error = new Error('DUMPBOX_SESSION_SECRET is a placeholder, low-diversity, or shorter than 32 characters. Generate one with: openssl rand -base64 48');
      error.code = 'INVALID_SESSION_SECRET';
      throw error;
    }
    return configured;
  }

  const dataDir = require('./host-adapter').getHostPort().paths.data;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const canonicalDataDir = fs.realpathSync(dataDir);
  if (!fs.statSync(canonicalDataDir).isDirectory()) throw new Error('DumpBox data directory is unavailable.');
  const secretPath = path.join(canonicalDataDir, '.session-secret');
  const readSecret = () => {
    let fd;
    try {
      fd = fs.openSync(secretPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const info = fs.fstatSync(fd);
      const named = fs.lstatSync(secretPath);
      if (!info.isFile() || info.nlink !== 1 || named.isSymbolicLink() || named.dev !== info.dev || named.ino !== info.ino) {
        throw new Error('DumpBox session secret file is not a private regular file.');
      }
      let openedPath;
      try { openedPath = fs.realpathSync(`/proc/self/fd/${fd}`); }
      catch {
        openedPath = fs.realpathSync(secretPath);
        const current = fs.statSync(openedPath);
        if (current.dev !== info.dev || current.ino !== info.ino) throw new Error('DumpBox session secret changed while opening.');
      }
      if (openedPath !== secretPath) throw new Error('DumpBox session secret escaped the data directory.');
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
      const value = fs.readFileSync(fd, 'utf8').trim();
      if (value.length < 64) throw new Error('DumpBox session secret file is invalid.');
      return value;
    } catch (error) {
      if (error.code === 'ELOOP') throw new Error('DumpBox session secret file must not be a symbolic link.');
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  try { return readSecret(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  const generated = crypto.randomBytes(48).toString('base64url');
  let fd;
  try {
    fd = fs.openSync(secretPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, generated + '\n', 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const directoryFd = fs.openSync(canonicalDataDir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(directoryFd); }
    finally { fs.closeSync(directoryFd); }
    return generated;
  } catch (error) {
    if (error.code === 'EEXIST') return readSecret();
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function setupSession(app, db) {
  // Guard the store's timer so it never touches a closed database (e.g. after
  // graceful shutdown/restore). better-sqlite3 throws "database connection is
  // not open" from prepare() once the handle is closed; the expiry cleanup is
  // best-effort and must not log or destabilize anything.
  const safeClient = {
    exec(sql) { if (db.open) db.exec(sql); },
    prepare(sql) {
      if (!db.open) {
        return { run() {}, all() { return []; }, get() { return undefined; }, iterate() { return [][Symbol.iterator](); } };
      }
      return db.prepare(sql);
    },
  };
  const store = new SQLiteStore({
    client: safeClient,
    expired: { clear: true, intervalMs: 1000 * 60 * 60 }
  });
  sessionStores.add(store);
  app.use(session({
    name: 'connect.sid',
    secret: getSessionSecret(),
    resave: false,
    saveUninitialized: false,
    store,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      // Secure by default whenever the request is HTTPS ('auto'). Explicit
      // DUMPBOX_COOKIE_SECURE=0 is an opt-out for trusted HTTP installs.
      secure: process.env.DUMPBOX_COOKIE_SECURE === '0'
        ? false
        : process.env.DUMPBOX_COOKIE_SECURE === '1'
          ? true
          : 'auto',
      maxAge: 1000 * 60 * 60 * 24 * 30
    }
  }));
}

function createAuth(db, { throttle } = {}) {
  function auth(req, res, next) {
    const authorization = String(req.get('Authorization') || '');
    if (authorization) {
      const bucket = `device:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
      const throttleState = throttle?.check(bucket);
      if (throttleState?.blocked) {
        res.set('Retry-After', String(throttleState.retryAfterSeconds));
        return authError(res, req, 429, 'Too many authentication attempts. Try again later.', 'TOO_MANY_ATTEMPTS');
      }
      const match = /^Bearer ([A-Za-z0-9_-]{32,160})$/.exec(authorization);
      if (!match) {
        if (throttleState) throttle?.recordFailure(throttleState.bucket);
        return authError(res, req, 401, 'Login required', 'UNAUTHENTICATED');
      }
      const tokenHash = crypto.createHash('sha256').update(match[1]).digest('hex');
      if (match[1].startsWith('dbx_nat_access_')) {
        const native = db.prepare(`SELECT s.id AS session_id,s.user_id,u.username,u.role
          FROM native_sessions s JOIN users u ON u.id=s.user_id
          WHERE s.access_token_hash=? AND s.access_expires_at>? AND s.revoked_at IS NULL AND u.enabled=1`).get(tokenHash, Date.now());
        if (!native) {
          if (throttleState) throttle?.recordFailure(throttleState.bucket);
          return authError(res, req, 401, 'Login required', 'UNAUTHENTICATED');
        }
        throttle?.recordSuccess(throttleState?.bucket);
        db.prepare('UPDATE native_sessions SET last_used_at=? WHERE id=?').run(Date.now(), native.session_id);
        const user = { id: native.user_id, username: native.username, role: native.role };
        req.authPrincipal = { type: 'native', user, deviceId: native.session_id };
        Object.defineProperty(req.session, 'user', { value: user, enumerable: false, configurable: true });
        return next();
      }
      const credential = db.prepare(`SELECT d.id AS device_id,d.user_id,d.scopes,u.username
        FROM device_credentials d JOIN users u ON u.id=d.user_id
        WHERE d.token_hash=? AND d.revoked_at IS NULL AND u.enabled=1`).get(tokenHash);
      if (!credential) {
        if (throttleState) throttle?.recordFailure(throttleState.bucket);
        return authError(res, req, 401, 'Login required', 'UNAUTHENTICATED');
      }
      const scopes = safeScopes(credential.scopes);
      if (!scopes.length || !permitsDeviceRequest(scopes, req)) {
        return authError(res, req, 403, 'Device credential does not permit this operation', 'FORBIDDEN');
      }
      throttle?.recordSuccess(throttleState?.bucket);
      db.prepare('UPDATE device_credentials SET last_used_at=? WHERE id=?')
        .run(new Date().toISOString(), credential.device_id);
      const user = { id: credential.user_id, username: credential.username, role: 'USER' };
      req.authPrincipal = { type: 'device', user, deviceId: credential.device_id, scopes };
      // Existing domain handlers read req.session.user. This non-enumerable
      // request-local property is omitted from express-session serialization.
      Object.defineProperty(req.session, 'user', { value: user, enumerable: false, configurable: true });
      return next();
    }

    const sid = req.session?.user?.id;

    if (!sid) {
      return authError(res, req, 401, 'Login required', 'UNAUTHENTICATED');
    }

    const u = db.prepare(
      "SELECT id,username,role,enabled FROM users WHERE id=?"
    ).get(sid);

    if (!u) {
      return req.session.destroy(() =>
        authError(res, req, 401, 'Login required', 'UNAUTHENTICATED')
      );
    }

    if (!u.enabled) {
      return req.session.destroy(() =>
        authError(res, req, 403, 'Account disabled', 'ACCOUNT_DISABLED')
      );
    }

    req.session.user = {
      id: u.id,
      username: u.username,
      role: u.role
    };
    req.authPrincipal = { type: 'session', user: req.session.user };

    next();
  }

  function admin(req, res, next) {
    auth(req, res, () => {
      if (req.authPrincipal?.type === 'device') {
        return authError(res, req, 403, 'Administrator access requires a browser session', 'BROWSER_SESSION_REQUIRED');
      }
      if (req.session.user.role !== 'ADMIN') {
        return res.status(403).json({
          error: 'Admin access required'
        });
      }

      next();
    });
  }

  // Public endpoints that also personalise a response (for example a Drop Room's
  // owner flag) must validate credentials when they are present, but still work
  // for anonymous guests.
  function optionalAuth(req, res, next) {
    if (String(req.get('Authorization') || '') || req.session?.user?.id) {
      return auth(req, res, next);
    }
    next();
  }
  auth.optionalAuth = optionalAuth;

  return {
    auth,
    optionalAuth,
    admin
  };
}

function closeSessionStores() {
  for (const store of sessionStores) {
    if (store.expiryTimer) clearInterval(store.expiryTimer);
    store.expiryTimer = null;
  }
  sessionStores.clear();
}

module.exports = {
  setupSession,
  closeSessionStores,
  createAuth,
  getSessionSecret,
  isValidConfiguredSessionSecret,
  authError
};
