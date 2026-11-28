#!/usr/bin/env node
/* ORIGIN-01: remote-HTTP policy must use the socket peer, never the Host header. */
'use strict';

const assert = require('node:assert/strict');
const security = require('../backend/core/security');

let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };

function request({ peer, host = 'localhost', origin, referer, secure = false, cookie = '', authorization = '', forwarded }) {
  const headers = { host };
  if (origin) headers.origin = origin;
  if (referer) headers.referer = referer;
  if (cookie) headers.cookie = cookie;
  if (authorization) headers.authorization = authorization;
  if (forwarded) headers['x-forwarded-for'] = forwarded;
  const req = {
    method: 'POST',
    secure,
    socket: { remoteAddress: peer },
    headers,
    get(name) { return headers[String(name).toLowerCase()]; }
  };
  let status = 200;
  let message = null;
  const res = {
    status(code) { status = code; return this; },
    json(body) { message = body.error; return this; }
  };
  let nextCalled = false;
  security.sameOriginMutations(req, res, () => { nextCalled = true; });
  return { status, message, nextCalled };
}

(async () => {
  assert.deepEqual(request({ peer: '203.0.113.7', host: 'localhost', origin: 'http://localhost' }).status, 403);
  pass('remote socket + Host: localhost is remote');

  assert.equal(request({ peer: '203.0.113.7', host: '127.0.0.1', origin: 'http://127.0.0.1' }).status, 403);
  pass('remote socket + Host: 127.0.0.1 is remote');

  const spoofed = request({ peer: '203.0.113.7', host: 'localhost', origin: 'http://localhost', forwarded: '127.0.0.1' });
  assert.equal(spoofed.status, 403);
  pass('spoofed forwarded headers do not make a remote socket local');

  const local = request({ peer: '127.0.0.1', host: 'localhost', origin: 'http://localhost' });
  assert.equal(local.status, 200);
  assert.equal(local.nextCalled, true);
  pass('real loopback socket remains local');

  const mapped = request({ peer: '::ffff:127.0.0.1', host: 'localhost', origin: 'http://localhost' });
  assert.equal(mapped.status, 200);
  pass('IPv4-mapped IPv6 loopback is normalized');

  const secureTransport = request({ peer: '127.0.0.1', host: 'app.example', origin: 'https://app.example', secure: true });
  assert.equal(secureTransport.status, 200);
  const claimedSecure = request({ peer: '203.0.113.7', host: 'app.example', origin: 'https://app.example', secure: false });
  assert.equal(claimedSecure.status, 403, 'a remote client must not claim HTTPS by origin alone');
  pass('secure transport is limited to the actual validated transport, not headers');

  const browserCookie = request({ peer: '127.0.0.1', host: 'localhost', cookie: 'connect.sid=signed' });
  assert.equal(browserCookie.status, 403);
  const bearer = request({ peer: '127.0.0.1', host: 'localhost', authorization: 'Bearer abc' });
  assert.equal(bearer.status, 200);
  pass('existing cookie/bearer origin behaviour is unchanged');

  console.log(`\n${passed} ORIGIN-01 behavioural checks passed.`);
})().catch(error => { console.error('FAIL ' + error.message); process.exit(1); });
