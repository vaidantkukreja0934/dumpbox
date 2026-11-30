'use strict';
/* Shared expiry bounds for file shares and note shares: 60 seconds to one year. */
const MIN_EXPIRY_SECONDS = 60;
const MAX_EXPIRY_SECONDS = 31536000;

function parseExpirySeconds(expiresIn) {
  if (expiresIn === undefined || expiresIn === null || expiresIn === '') return null;
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds < MIN_EXPIRY_SECONDS || seconds > MAX_EXPIRY_SECONDS) {
    throw new Error('Invalid expiry');
  }
  return new Date(Date.now() + seconds * 1000).toISOString();
}

module.exports = { parseExpirySeconds, MIN_EXPIRY_SECONDS, MAX_EXPIRY_SECONDS };
