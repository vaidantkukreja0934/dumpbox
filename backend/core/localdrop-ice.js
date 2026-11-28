'use strict';

const crypto = require('node:crypto');

function parseTurnUrls(value) {
  if (value == null || value === '') return [];
  const urls = String(value).split(',').map(item => item.trim()).filter(Boolean);
  if (urls.length < 1 || urls.length > 10 || urls.some(url => !/^turns?:[^\s,]+$/i.test(url))) {
    throw new Error('DUMPBOX_TURN_URLS must contain up to 10 comma-separated turn: or turns: URLs');
  }
  return urls;
}

function createIceServerProvider(env = process.env, { now = () => Date.now() } = {}) {
  const turnUrls = parseTurnUrls(env.DUMPBOX_TURN_URLS);
  const secret = String(env.DUMPBOX_TURN_SECRET || '');
  const ttlSeconds = env.DUMPBOX_TURN_TTL_SECONDS === undefined ? 600 : Number(env.DUMPBOX_TURN_TTL_SECONDS);
  if (!!turnUrls.length !== !!secret) throw new Error('DUMPBOX_TURN_URLS and DUMPBOX_TURN_SECRET must be configured together');
  if (secret && Buffer.byteLength(secret) < 32) throw new Error('DUMPBOX_TURN_SECRET must contain at least 32 bytes');
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 3600) throw new Error('DUMPBOX_TURN_TTL_SECONDS must be 60–3600');

  return function iceServers() {
    const servers = [{ urls: 'stun:stun.l.google.com:19302' }];
    const issuedAt = now();
    if (turnUrls.length) {
      const expires = Math.floor(issuedAt / 1000) + ttlSeconds;
      const username = `${expires}:${crypto.randomBytes(12).toString('hex')}`;
      const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
      servers.push({ urls: turnUrls, username, credential });
    }
    return { iceServers: servers, expiresAt: turnUrls.length ? new Date(issuedAt + ttlSeconds * 1000).toISOString() : null };
  };
}

module.exports = { parseTurnUrls, createIceServerProvider };
