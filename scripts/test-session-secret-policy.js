'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isValidConfiguredSessionSecret, getSessionSecret } = require('../backend/core/auth');

const root = path.join(__dirname, '..');
const randomSecret = crypto.randomBytes(48).toString('base64url');
const rejected = [
  '',
  'short',
  'change-me-to-a-long-random-secret',
  'CHANGEME-to-a-long-random-secret',
  'change_this_to_a_long_random_secret_value',
  'replace-with-your-own-long-random-secret-value',
  'your-secret-goes-here-and-is-long-enough-xxxx',
  'placeholder-secret-that-is-long-enough-to-pass',
  'placeholdersecretthatislongenoughwithoutseparators',
  'A'.repeat(32),
  'abc'.repeat(12),
  '0123456789'.repeat(4),
  'aA1!'.repeat(10)
];
for (const value of rejected) assert.equal(isValidConfiguredSessionSecret(value), false, `must reject: ${value || '<empty>'}`);
console.log('PASS known placeholders, empty and short secrets are rejected');

assert.equal(isValidConfiguredSessionSecret(randomSecret), true);
assert.equal(isValidConfiguredSessionSecret(crypto.randomBytes(32).toString('hex')), true);
console.log('PASS strong random secrets are accepted');

const original = process.env.DUMPBOX_SESSION_SECRET;
try {
  process.env.DUMPBOX_SESSION_SECRET = 'change-me-to-a-long-random-secret';
  let error;
  try { getSessionSecret(); } catch (caught) { error = caught; }
  assert.ok(error, 'placeholder secret must throw');
  assert.equal(error.code, 'INVALID_SESSION_SECRET');
  assert.match(error.message, /openssl rand -base64 48/);
  assert.equal(error.message.includes('change-me-to-a-long-random-secret'), false, 'error must not echo the secret');
  console.log('PASS configured placeholder throws actionable error without echoing the secret');

  process.env.DUMPBOX_SESSION_SECRET = randomSecret;
  assert.equal(getSessionSecret(), randomSecret);
  console.log('PASS configured random secret is accepted without generating a file');
} finally {
  if (original === undefined) delete process.env.DUMPBOX_SESSION_SECRET;
  else process.env.DUMPBOX_SESSION_SECRET = original;
}

const compose = fs.readFileSync(path.join(root, 'docker-compose.example.yml'), 'utf8');
const systemd = fs.readFileSync(path.join(root, 'deploy/systemd/dumpbox.service.example'), 'utf8');
assert.equal(isValidConfiguredSessionSecret('REPLACE_WITH_OUTPUT_OF_OPENSSL_RAND_BASE64_48'), false);
assert.match(compose, /REPLACE_WITH_OUTPUT_OF_OPENSSL_RAND_BASE64_48/);
assert.equal(compose.includes('change-me-to-a-long-random-secret'), false);
assert.match(systemd, /^EnvironmentFile=\/etc\/dumpbox\.env$/m);
assert.equal(systemd.includes('Environment=DUMPBOX_SESSION_SECRET='), false,
  'systemd unit must not embed the session secret');
console.log('PASS deployment examples keep secrets out of committed configuration');
