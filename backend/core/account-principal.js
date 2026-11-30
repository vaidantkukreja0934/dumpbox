'use strict';

/**
 * Narrowly scoped account-owner authorization.
 *
 * Browser sessions and native bearer sessions may manage the account they are
 * authenticated as. Device credentials, anonymous requests and admin-only
 * principals are deliberately excluded; administrative routes keep their own
 * `admin` middleware and CSRF/origin protections.
 */
function isAccountOwner(req) {
  const type = req.authPrincipal?.type;
  return type === 'session' || type === 'native';
}

function requireAccountOwner(req, res, next) {
  if (!isAccountOwner(req)) {
    return res.status(403).set('Cache-Control', 'no-store').json({ error: 'Account access requires your own login' });
  }
  next();
}

function accountOwnerId(req) {
  return Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
}

function accountOwnerUsername(req) {
  return String(req.authPrincipal?.user?.username ?? req.session?.user?.username ?? '');
}

// Native bearer requests have no browser session to preserve. Passing null
// makes password changes revoke every browser session, which is the safe
// behaviour for a remote account-owner action.
function accountOwnerSessionId(req) {
  return req.authPrincipal?.type === 'session' ? req.sessionID : null;
}

module.exports = {
  isAccountOwner,
  requireAccountOwner,
  accountOwnerId,
  accountOwnerUsername,
  accountOwnerSessionId
};
