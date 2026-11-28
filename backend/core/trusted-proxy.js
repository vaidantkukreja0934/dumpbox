'use strict';

const net = require('node:net');

const NAMED_NETWORKS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const MAX_TRUSTED_PROXIES = 32;

function parseTrustedProxies(value = process.env.DUMPBOX_TRUST_PROXY) {
  if (value === undefined || String(value).trim() === '') return false;
  if (typeof value !== 'string') throw new TypeError('DUMPBOX_TRUST_PROXY must be a comma-separated string of IPs/CIDRs');
  const entries = value.split(',').map(item => item.trim());
  if (!entries.length || entries.length > MAX_TRUSTED_PROXIES || entries.some(item => !item)) {
    throw new Error(`DUMPBOX_TRUST_PROXY must contain 1–${MAX_TRUSTED_PROXIES} nonempty entries`);
  }
  const unique = new Set();
  for (const entry of entries) {
    if (entry === '*' || entry.toLowerCase() === 'true') {
      throw new Error('DUMPBOX_TRUST_PROXY cannot trust every proxy');
    }
    if (NAMED_NETWORKS.has(entry.toLowerCase())) {
      const normalized = entry.toLowerCase();
      if (unique.has(normalized)) throw new Error(`DUMPBOX_TRUST_PROXY contains a duplicate entry: ${entry}`);
      unique.add(normalized);
      continue;
    }
    const [address, prefixText, extra] = entry.split('/');
    const family = net.isIP(address);
    if (!family || extra !== undefined) throw new Error(`DUMPBOX_TRUST_PROXY contains an invalid IP/CIDR: ${entry}`);
    if (prefixText !== undefined) {
      if (!/^\d{1,3}$/.test(prefixText)) throw new Error(`DUMPBOX_TRUST_PROXY contains an invalid CIDR prefix: ${entry}`);
      const prefix = Number(prefixText);
      if (prefix > (family === 4 ? 32 : 128)) throw new Error(`DUMPBOX_TRUST_PROXY contains an invalid CIDR prefix: ${entry}`);
    }
    const normalized = `${address.toLowerCase()}${prefixText === undefined ? '' : `/${Number(prefixText)}`}`;
    if (unique.has(normalized)) throw new Error(`DUMPBOX_TRUST_PROXY contains a duplicate entry: ${entry}`);
    unique.add(normalized);
  }
  return Object.freeze(entries);
}

module.exports = { MAX_TRUSTED_PROXIES, parseTrustedProxies };
