const isPrivateIpv4 = host => {
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b] = octets;
  return a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
};

const isPrivateAddress = hostname => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (isPrivateIpv4(host)) return true;
  return host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:');
};

/** Validate a user-entered dumpbox URL without changing its optional subpath. */
export function validateNativeServerUrl(input) {
  const value = String(input || '').trim();
  if (!value || value.length > 2048) throw new Error('Enter a valid dumpbox server address.');
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`); }
  catch { throw new Error('Enter a valid dumpbox server address.'); }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP or HTTPS server address without credentials, query, or fragment.');
  }
  if (url.protocol === 'http:' && !isPrivateAddress(url.hostname)) {
    throw new Error('Use HTTPS for servers outside your private network.');
  }
  url.pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
  return url.origin + (url.pathname === '/' ? '' : url.pathname);
}

/** Build a public link for the active native server without ever using loopback. */
export function nativeServerPublicUrl(route) {
  const suffix = String(route || '').replace(/^\/+/, '');
  if (window.__DUMPBOX_NATIVE__) {
    try {
      const values = JSON.parse(localStorage.getItem('dumpbox.native.servers') || '[]');
      const stored = Array.isArray(values) && typeof values[0] === 'string' ? validateNativeServerUrl(values[0]) : null;
      const server = stored ? new URL(stored) : null;
      if (server) return new URL(suffix, `${server.origin}${server.pathname.replace(/\/$/, '')}/`).href;
    } catch {}
  }
  return new URL(`/dumpbox/${suffix}`, window.location.origin).href;
}
