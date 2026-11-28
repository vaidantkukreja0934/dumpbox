'use strict';

function createRequestLimiter(db, defaults = {}) {
  const defaultWindowMs = Math.max(1000, Number(defaults.windowMs) || 60_000);
  const defaultMaxRequests = Math.max(1, Math.trunc(Number(defaults.maxRequests) || 120));
  const defaultBlockMs = Math.max(1000, Number(defaults.blockMs) || defaultWindowMs);
  let checks = 0;

  function consume(key, { windowMs = defaultWindowMs, maxRequests = defaultMaxRequests, blockMs = defaultBlockMs, now = Date.now() } = {}) {
    const bucket = String(key || 'unknown').slice(0, 200);
    const window = Math.max(1000, Number(windowMs) || defaultWindowMs);
    const maximum = Math.max(1, Math.trunc(Number(maxRequests) || defaultMaxRequests));
    const block = Math.max(1000, Number(blockMs) || defaultBlockMs);
    const tx = db.transaction(() => {
      const row = db.prepare('SELECT window_started_at,request_count,blocked_until FROM request_budgets WHERE bucket=?').get(bucket);
      if (row && Number(row.blocked_until || 0) > now) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((Number(row.blocked_until) - now) / 1000)) };
      }
      const expired = !row || now - Number(row.window_started_at) >= window || Number(row.window_started_at) > now;
      const startedAt = expired ? now : Number(row.window_started_at);
      const count = expired ? 0 : Number(row.request_count);
      if (count >= maximum) {
        const blockedUntil = now + block;
        db.prepare('UPDATE request_budgets SET blocked_until=? WHERE bucket=?').run(blockedUntil, bucket);
        return { allowed: false, retryAfterSeconds: Math.ceil(block / 1000) };
      }
      db.prepare(`INSERT INTO request_budgets(bucket,window_started_at,request_count,blocked_until)
        VALUES(?,?,1,NULL) ON CONFLICT(bucket) DO UPDATE SET
        window_started_at=excluded.window_started_at,request_count=?,blocked_until=NULL`)
        .run(bucket, startedAt, count + 1);
      return { allowed: true, remaining: Math.max(0, maximum - count - 1) };
    });
    const result = tx.immediate();
    checks += 1;
    if (checks % 256 === 0) db.prepare('DELETE FROM request_budgets WHERE window_started_at < ? AND COALESCE(blocked_until,0) < ?')
      .run(now - 24 * 60 * 60 * 1000, now);
    return result;
  }

  return { consume };
}

/**
 * Express middleware that rate-limits mutating requests on sensitive routes
 * (default: administrative API under /api/admin and /api/v1/admin).
 * Buckets are keyed by IP + method + path in SQLite, so limits survive
 * restarts; failing safe with HTTP 429 and a Retry-After header.
 * Read requests (GET/HEAD/OPTIONS) are never limited here.
 */
function createAdminRateLimitMiddleware(db, defaults = {}) {
  const limiter = createRequestLimiter(db, defaults);
  const maxRequests = Math.max(1, Math.trunc(Number(defaults.maxRequests) || 120));
  const windowMs = Math.max(1000, Number(defaults.windowMs) || 60_000);
  const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  return function adminRateLimit(req, res, next) {
    if (!MUTATING.has(req.method)) return next();
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const key = 'admin|' + ip + '|' + req.method + ' ' + req.path;
    const result = limiter.consume(key, { windowMs, maxRequests });
    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many administrative actions. Please wait and try again.', retryAfterSeconds: result.retryAfterSeconds } });
    }
    return next();
  };
}

module.exports = { createRequestLimiter, createAdminRateLimitMiddleware };
