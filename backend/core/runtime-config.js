'use strict';

const net = require('node:net');

function configError(message) {
  return Object.assign(new Error(message), { code: 'INVALID_SERVER_CONFIG' });
}

function validHostname(host) {
  if (!host || host.length > 253 || /[\s\x00-\x1f\x7f]/.test(host)) return false;
  if (net.isIP(host)) return true;
  if (/^[0-9.]+$/.test(host)) return false;
  const normalized = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!normalized) return false;
  return normalized.split('.').every(label => label.length > 0 && label.length <= 63 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}

function isWildcardBind(host) {
  return host === '0.0.0.0' || host === '::' || host === '::/0' || host === '*';
}

function resolveListenConfig(env = process.env, {
  portKey = 'PORT', hostKey = 'HOST', defaultPort = 3070, defaultHost = '127.0.0.1'
} = {}) {
  const portValue = env[portKey] === undefined || env[portKey] === '' ? String(defaultPort) : String(env[portKey]);
  if (!/^[0-9]{1,5}$/.test(portValue)) throw configError(`${portKey} must be an integer from 1 to 65535.`);
  const port = Number(portValue);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw configError(`${portKey} must be an integer from 1 to 65535.`);
  }
  const host = env[hostKey] === undefined || env[hostKey] === '' ? defaultHost : String(env[hostKey]).trim();
  if (!validHostname(host)) throw configError(`${hostKey} must be an IP address or valid hostname.`);
  if (isWildcardBind(host) && env.DUMPBOX_ALLOW_WILDCARD_BIND !== '1') {
    throw configError(`${hostKey}=${host} binds every interface. Set an explicit interface address, or set DUMPBOX_ALLOW_WILDCARD_BIND=1 only when a firewall or container boundary restricts access.`);
  }
  return Object.freeze({ host, port });
}

module.exports = { resolveListenConfig, validHostname, isWildcardBind };
