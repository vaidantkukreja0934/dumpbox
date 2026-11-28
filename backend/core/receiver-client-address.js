'use strict';

/**
 * Conservative client-identity resolution for the isolated Universal Drop
 * receiver. Express `trust proxy` is deliberately NOT enabled: forwarded
 * identity is used only when the immediate peer is an explicitly configured
 * loopback proxy hop and the forwarding chain is unambiguous.
 */

const net = require('node:net');

function ipToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255 || (part.length > 1 && part.startsWith('0'))) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function isLoopbackAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return address.startsWith('127.');
  if (family === 6) return address === '::1' || address === '0:0:0:0:0:0:0:1';
  return false;
}

function parseTrustedReceiverProxies(value) {
  if (value === undefined || String(value).trim() === '') return Object.freeze([]);
  if (typeof value !== 'string') throw new TypeError('DUMPBOX_UDROP_TRUST_PROXY must be a comma-separated string');
  const entries = value.split(',').map(item => item.trim());
  if (!entries.length || entries.length > 16 || entries.some(item => !item)) {
    throw new Error('DUMPBOX_UDROP_TRUST_PROXY must contain 1–16 nonempty entries');
  }
  const unique = new Set();
  for (const entry of entries) {
    if (entry === '*' || entry.toLowerCase() === 'true') {
      throw new Error('DUMPBOX_UDROP_TRUST_PROXY cannot trust every proxy');
    }
    if (entry.toLowerCase() === 'loopback') {
      unique.add('loopback');
      continue;
    }
    const [address, prefixText, extra] = entry.split('/');
    if (!net.isIP(address) || extra !== undefined) throw new Error(`Invalid DUMPBOX_UDROP_TRUST_PROXY entry: ${entry}`);
    if (!isLoopbackAddress(address)) throw new Error(`DUMPBOX_UDROP_TRUST_PROXY may only contain loopback hops: ${entry}`);
    if (prefixText !== undefined) {
      if (!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > (net.isIP(address) === 4 ? 32 : 128)) {
        throw new Error(`Invalid DUMPBOX_UDROP_TRUST_PROXY CIDR: ${entry}`);
      }
    }
    unique.add(`${address.toLowerCase()}${prefixText === undefined ? '' : `/${Number(prefixText)}`}`);
  }
  return Object.freeze([...unique]);
}

function trustedMatch(address, entries) {
  for (const entry of entries) {
    if (entry === 'loopback' && isLoopbackAddress(address)) return true;
    const [cidr, prefixText] = entry.split('/');
    if (address === cidr) return true;
    if (prefixText === undefined || net.isIP(cidr) !== 4 || net.isIP(address) !== 4) continue;
    const base = ipToInt(cidr);
    const value = ipToInt(address);
    if (base === null || value === null) continue;
    const prefix = Number(prefixText);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((base & mask) === (value & mask)) return true;
  }
  return false;
}

function forwardedValues(req) {
  if (!req || !req.rawHeaders) return [];
  const values = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === 'x-forwarded-for') values.push(String(req.rawHeaders[i + 1] || ''));
  }
  return values;
}

/**
 * Returns { address, source } on success, or { rejected: true, reason } when a
 * trusted proxy supplies an unusable or ambiguous forwarding chain.
 */
function resolveReceiverClient(req, trustedProxies = []) {
  const socketAddress = req?.socket?.remoteAddress || req?.ip || 'unknown';
  if (!trustedMatch(socketAddress, trustedProxies)) {
    return { address: socketAddress, source: 'socket' };
  }
  const values = forwardedValues(req);
  if (values.length !== 1) {
    if (values.length === 0) return { address: socketAddress, source: 'socket-trusted-proxy' };
    return { rejected: true, reason: 'ambiguous_forwarded_chain' };
  }
  const chain = values[0].split(',').map(item => item.trim()).filter(Boolean);
  if (!chain.length || chain.some(item => !net.isIP(item))) {
    return { rejected: true, reason: 'malformed_forwarded_chain' };
  }
  // Walk from the proxy closest to us leftwards. Every trusted hop is skipped;
  // the first untrusted hop is the client. Anything left of it is ambiguous and
  // would let a sender rotate headers to escape its bucket.
  let client = null;
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i];
    if (trustedMatch(hop, trustedProxies)) continue;
    if (client !== null) return { rejected: true, reason: 'ambiguous_forwarded_chain' };
    client = hop;
  }
  if (!client) return { rejected: true, reason: 'no_forwarded_client' };
  return { address: client, source: 'forwarded' };
}

function createReceiverClientResolver({ env = process.env, logger = console } = {}) {
  const trusted = parseTrustedReceiverProxies(env.DUMPBOX_UDROP_TRUST_PROXY);
  if (trusted.length) {
    logger.log(`[DumpBox Universal Drop] Trusting forwarded identity only from loopback proxy hops: ${trusted.join(', ')}`);
  }
  return req => resolveReceiverClient(req, trusted);
}

module.exports = {
  parseTrustedReceiverProxies,
  resolveReceiverClient,
  createReceiverClientResolver,
  isLoopbackAddress
};
