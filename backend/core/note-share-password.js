'use strict';

const crypto = require('node:crypto');

async function verifyNoteSharePassword({ token, ip, password, passwordHash, throttle, bcrypt }) {
  const fingerprint = crypto.createHash('sha256').update(String(token)).digest('hex');
  const attempts = throttle.check(`note-share:${fingerprint}|${String(ip || 'unknown')}`);
  if (attempts.blocked) {
    return { ok: false, status: 429, retryAfterSeconds: attempts.retryAfterSeconds, fingerprint };
  }
  if (typeof password !== 'string' || password.length === 0 ||
      !(await bcrypt.compare(password, passwordHash))) {
    throttle.recordFailure(attempts.bucket);
    return { ok: false, status: 401, fingerprint };
  }
  throttle.recordSuccess(attempts.bucket);
  return { ok: true, fingerprint };
}

module.exports = { verifyNoteSharePassword };
