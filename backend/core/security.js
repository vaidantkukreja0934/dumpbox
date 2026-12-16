'use strict';

// PROPFIND is read-only (RFC 4918 §9.1, like GET) and WebDAV clients such as
// GNOME Files/GVFS issue it to discover collections; classifying it as a
// state-changing mutation made every davs:// mount fail with 403 behind a
// TLS-terminating proxy. It stays authenticated by the WebDAV router.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND']);

// Loopback address forms (IPv4, IPv6, IPv4-mapped) plus the conventional
// hostname. Only these are eligible for the explicit loopback HTTP carve-out.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function hostnameOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let host = raw.split(':')[0];
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host.toLowerCase();
}

function isLoopbackRequest(req) {
  const host = hostnameOf(req.get('Host'));
  if (!LOOPBACK_HOSTS.has(host)) return false;
  const addr = String(req.socket?.remoteAddress || '');
  return LOOPBACK_ADDRS.has(addr);
}

// A request is treated as secure when it arrived over TLS (directly, or via a
// trusted forwarded proxy) OR when it is an explicit loopback HTTP request.
// Remote insecure HTTP is never considered secure and is rejected below.
function requestIsSecure(req) {
  return req.secure || isLoopbackRequest(req);
}

// Optional deployment pin. When set to a comma-separated list of exact
// origins, mutations are accepted only when Origin/Referer matches one of
// them, instead of trusting the request Host header.
function configuredCanonicalOrigins(env = process.env) {
  return String(env.DUMPBOX_CANONICAL_ORIGINS || '')
    .split(',')
    .map(value => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  });
  // Set DUMPBOX_COOKIE_SECURE=1 only when the client-facing connection uses HTTPS.
  if (process.env.DUMPBOX_COOKIE_SECURE === '1') {
    const includeSubDomains = process.env.DUMPBOX_HSTS_INCLUDE_SUBDOMAINS === '1' ? '; includeSubDomains' : '';
    res.set('Strict-Transport-Security', `max-age=31536000${includeSubDomains}`);
  }
  next();
}

function sameOriginMutations(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();

  // Remote insecure HTTP is never allowed for state-changing requests, with or
  // without origin metadata. Only loopback HTTP (or any secure transport) is
  // accepted. This is the explicit, narrowly restricted loopback policy.
  if (!requestIsSecure(req)) {
    return res.status(403).json({ error: 'Remote insecure HTTP is not allowed' });
  }

  const suppliedOrigin = req.get('Origin');
  const referer = req.get('Referer');
  if (!suppliedOrigin && !referer) {
    const hasBrowserSession=/(?:^|;)\s*connect\.sid=/i.test(String(req.headers.cookie||''));
    if(hasBrowserSession&&!req.get('Authorization'))return res.status(403).json({error:'Origin metadata is required for cookie-authenticated mutations'});
    return next(); // Initial login and bearer clients may omit browser origin metadata.
  }
  try {
    const candidate = suppliedOrigin || new URL(referer).origin;
    if (candidate === 'null') return res.status(403).json({ error: 'Cross-origin state-changing request rejected' });
    const canonical = configuredCanonicalOrigins();
    if (canonical.length) {
      if (!canonical.includes(candidate)) return res.status(403).json({ error: 'Cross-origin state-changing request rejected' });
    } else {
      const origin = new URL(candidate);
      const expectedProtocol = (req.secure || process.env.DUMPBOX_COOKIE_SECURE === '1') ? 'https:' : 'http:';
      if (origin.host.toLowerCase() !== String(req.get('Host') || '').toLowerCase()
        || origin.protocol !== expectedProtocol) {
        return res.status(403).json({ error: 'Cross-origin state-changing request rejected' });
      }
    }
  } catch {
    return res.status(403).json({ error: 'Invalid request origin' });
  }
  next();
}

module.exports = { securityHeaders, sameOriginMutations, isLoopbackRequest, requestIsSecure, configuredCanonicalOrigins };
