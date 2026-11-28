'use strict';

const MAX_LOGIN_PASSWORD_CHARS = 1024;

async function verifyLoginPassword({ password, passwordHash, accountEnabled = true, compare, dummyHash } = {}) {
  if (typeof compare !== 'function' || typeof dummyHash !== 'string' || !dummyHash) {
    throw new TypeError('Login verification requires a comparator and dummy hash');
  }
  const usableHash = typeof passwordHash === 'string' && passwordHash ? passwordHash : dummyHash;
  const usablePassword = typeof password === 'string' && password.length <= MAX_LOGIN_PASSWORD_CHARS
    ? password
    : '';
  // Always execute exactly one stored-hash comparison, even for malformed or
  // oversized caller input. This keeps the unknown-account path cost matched.
  const matches = await compare(usablePassword, usableHash);
  return typeof passwordHash === 'string' && !!passwordHash && accountEnabled === true && matches === true;
}

module.exports = { MAX_LOGIN_PASSWORD_CHARS, verifyLoginPassword };
