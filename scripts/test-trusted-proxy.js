'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { parseTrustedProxies } = require('../backend/core/trusted-proxy');

async function getObservedIp(trustProxy, forwardedFor) {
  const app = express();
  app.set('trust proxy', trustProxy);
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/ip`, {
      headers: { 'X-Forwarded-For': forwardedFor }
    });
    return (await response.json()).ip;
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function main() {
  const configuredTrust = process.env.DUMPBOX_TRUST_PROXY;
  delete process.env.DUMPBOX_TRUST_PROXY;
  try {
    assert.equal(parseTrustedProxies(), false, 'unset env must disable trust');
  } finally {
    if (configuredTrust === undefined) delete process.env.DUMPBOX_TRUST_PROXY;
    else process.env.DUMPBOX_TRUST_PROXY = configuredTrust;
  }
  assert.equal(parseTrustedProxies('   '), false);
  assert.deepEqual(parseTrustedProxies('127.0.0.1, 10.0.0.0/8, ::1/128, loopback'),
    ['127.0.0.1', '10.0.0.0/8', '::1/128', 'loopback']);
  for (const invalid of ['*', 'true', 'example.com', '127.0.0.1/33', '::1/129', '127.0.0.1,,10.0.0.1', 'loopback,LOOPBACK']) {
    assert.throws(() => parseTrustedProxies(invalid), undefined, `reject unsafe/invalid proxy config ${invalid}`);
  }
  assert.equal(await getObservedIp(false, '198.51.100.25'), '127.0.0.1',
    'forwarded headers are ignored when proxy trust is not configured');
  assert.equal(await getObservedIp(parseTrustedProxies('127.0.0.1'), '198.51.100.25'), '198.51.100.25',
    'the client address is read from the forwarded chain only when the direct proxy is trusted');
  console.log('Trusted proxy checks passed: fail-closed defaults, CIDR validation, and trusted-hop client IP handling.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
