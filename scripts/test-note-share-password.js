'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { verifyNoteSharePassword } = require('../backend/core/note-share-password');

async function main() {
  const token = 'unit-test-note-share-bearer-token';
  const expectedFingerprint = crypto.createHash('sha256').update(token).digest('hex');
  const state = { blocked: false, compares: 0, failures: [], successes: [], buckets: [] };
  const throttle = {
    check(bucket) {
      state.buckets.push(bucket);
      return state.blocked
        ? { blocked: true, retryAfterSeconds: 17, bucket }
        : { blocked: false, bucket };
    },
    recordFailure(bucket) { state.failures.push(bucket); },
    recordSuccess(bucket) { state.successes.push(bucket); }
  };
  const bcrypt = {
    async compare(password, hash) {
      state.compares += 1;
      assert.equal(hash, 'fixture-hash');
      return password === 'correct-password';
    }
  };
  const input = { token, ip: '127.0.0.1', passwordHash: 'fixture-hash', throttle, bcrypt };

  const missing = await verifyNoteSharePassword({ ...input, password: '' });
  assert.equal(missing.status, 401);
  assert.equal(state.compares, 0, 'empty passwords should not invoke bcrypt');
  assert.deepEqual(state.failures, [state.buckets.at(-1)]);

  const wrong = await verifyNoteSharePassword({ ...input, password: 'wrong-password' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.fingerprint, expectedFingerprint);
  assert.equal(state.compares, 1);
  assert.deepEqual(state.failures.at(-1), state.buckets.at(-1));

  const right = await verifyNoteSharePassword({ ...input, password: 'correct-password' });
  assert.equal(right.ok, true);
  assert.equal(right.fingerprint, expectedFingerprint);
  assert.deepEqual(state.successes.at(-1), state.buckets.at(-1));

  state.blocked = true;
  const beforeBlockedCompare = state.compares;
  const blocked = await verifyNoteSharePassword({ ...input, password: 'correct-password' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfterSeconds, 17);
  assert.equal(state.compares, beforeBlockedCompare, 'blocked attempts should not invoke bcrypt');
  assert.ok(state.buckets.every(bucket => !bucket.includes(token)), 'throttle buckets must not contain the raw bearer token');
  assert.ok(state.buckets.every(bucket => bucket.includes(expectedFingerprint)));

  console.log('Note-share password verification tests passed: empty, wrong, correct, throttled, and fingerprint-safe cases.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
