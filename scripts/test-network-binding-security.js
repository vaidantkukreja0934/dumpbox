#!/usr/bin/env node
'use strict';

/* NET-01, NET-02, WEBDAV-01: secure binding defaults and example topology. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const { resolveListenConfig } = require('../backend/core/runtime-config');
const { isValidConfiguredSessionSecret } = require('../backend/core/auth');
let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };

assert.equal(resolveListenConfig({}).host, '127.0.0.1');
assert.equal(resolveListenConfig({ PORT: '3070' }).host, '127.0.0.1');
pass('default backend bind is loopback');

assert.equal(resolveListenConfig({ HOST: '192.168.1.10' }).host, '192.168.1.10');
assert.equal(resolveListenConfig({ HOST: 'localhost' }).host, 'localhost');
pass('explicit LAN interface and hostname remain supported');

assert.throws(() => resolveListenConfig({ HOST: '0.0.0.0' }), /binds every interface/);
assert.throws(() => resolveListenConfig({ HOST: '::' }), /binds every interface/);
assert.equal(resolveListenConfig({ HOST: '0.0.0.0', DUMPBOX_ALLOW_WILDCARD_BIND: '1' }).host, '0.0.0.0');
assert.throws(() => resolveListenConfig({ HOST: 'bad host' }), /valid hostname/);
pass('wildcard binds require explicit opt-in; invalid bind fails clearly');

const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.example.yml'), 'utf8');
assert.match(compose, /127\.0\.0\.1:3070:3070/);
assert.doesNotMatch(compose, /["']3070:3070["']/);
assert.match(compose, /DUMPBOX_COOKIE_SECURE=1/);
assert.match(compose, /WebDAV Basic credentials require HTTPS/);
assert.match(compose, /HOST=0\.0\.0\.0/);
assert.match(compose, /DUMPBOX_ALLOW_WILDCARD_BIND=1/);
pass('Docker bridge example publishes loopback only with explicit container opt-in');

const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
assert.match(dockerfile, /HOST=127\.0\.0\.1/);
assert.match(dockerfile, /DUMPBOX_ALLOW_WILDCARD_BIND=0/);
pass('image defaults to loopback binding without wildcard opt-in');

const unit = fs.readFileSync(path.join(ROOT, 'deploy/systemd/dumpbox.service.example'), 'utf8');
assert.match(unit, /Environment=HOST=127\.0\.0\.1/);
assert.match(unit, /Environment=DUMPBOX_COOKIE_SECURE=1/);
assert.ok(!unit.includes('change-me-to-a-long-random-secret'));
pass('systemd production example uses loopback and secure cookies');

const dockerDoc = fs.readFileSync(path.join(ROOT, 'docs/DOCKER.md'), 'utf8');
assert.match(dockerDoc, /reverse proxy/);
assert.match(dockerDoc, /HTTP Basic/);
assert.match(dockerDoc, /DUMPBOX_COOKIE_SECURE=1/);
pass('Docker documentation explains HTTPS topology');

assert.equal(isValidConfiguredSessionSecret('change-me-to-a-long-random-secret'), false);
assert.equal(isValidConfiguredSessionSecret('REPLACE_WITH_OUTPUT_OF_OPENSSL_RAND_BASE64_48'), false);
assert.equal(isValidConfiguredSessionSecret('a'.repeat(48)), false);
assert.equal(isValidConfiguredSessionSecret(require('node:crypto').randomBytes(48).toString('base64url')), true);
pass('example secrets and low-diversity values are not deployable values');

console.log(`\n${passed} network/security default checks passed.`);
