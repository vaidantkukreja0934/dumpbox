'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const security = require(path.join(ROOT, 'backend/core/security.js'));
const uploadRequestsDomain = require(path.join(ROOT, 'backend/core/upload-requests.js'));
const { createPublicDropApp, resolveUpstreamTarget } = require(path.join(ROOT, 'backend/public-drop.js'));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function fakeRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    set(name, value) { headers[String(name).toLowerCase()] = String(value); },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function fakeReq(overrides = {}) {
  const headers = overrides.headers || {};
  return {
    method: overrides.method || 'POST',
    secure: !!overrides.secure,
    socket: { remoteAddress: overrides.remoteAddress || '127.0.0.1' },
    headers,
    get(name) { return headers[String(name).toLowerCase()]; }
  };
}

async function withEnv(values, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await fn(); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function publicDropHeaders() {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Location': 'https://evil.example/',
      'Refresh': '0;url=https://evil.example/',
      'Set-Cookie': 'sid=attacker',
      'X-Evil': 'should-not-pass'
    });
    res.end(JSON.stringify({
      xff: req.headers['x-forwarded-for'] || null,
      host: req.headers.host || null,
      authorization: req.headers.authorization || null,
      cookie: req.headers.cookie || null
    }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const port = await freePort();
  const app = createPublicDropApp({
    backendUrl: `http://127.0.0.1:${upstreamPort}`,
    distRoot: path.join(ROOT, 'frontend', 'dist')
  });
  const server = app.listen(port, '127.0.0.1');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/rooms/ABC123`, {
      headers: { 'X-Forwarded-For': '1.2.3.4', Authorization: 'Bearer client-secret', Cookie: 'sid=client-secret' }
    });
    const body = await response.json();
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('refresh'), null);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('x-evil'), null);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(body.xff, null, 'caller-supplied forwarding chain must be stripped');
    assert.equal(body.authorization, null, 'client credentials must not be forwarded');
    assert.equal(body.cookie, null, 'client cookies must not be forwarded');
    assert.equal(body.host, `127.0.0.1:${upstreamPort}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
  }
}

async function publicDropRequestValidation() {
  const backend = new URL('http://127.0.0.1:3070');
  assert.equal(resolveUpstreamTarget('/api/rooms/ABC123', backend).pathname, '/api/rooms/ABC123');
  assert.equal(resolveUpstreamTarget('/api/rooms/ABC123?x=1&y=2', backend).search, '?x=1&y=2');
  assert.equal(resolveUpstreamTarget('/api/rooms/a%2Fb?x=1', backend).pathname, '/api/rooms/a%2Fb');
  for (const target of [
    'http://evil.example/api/rooms/ABC123',
    'https://evil.example/api/rooms/ABC123',
    '//evil.example/api/rooms/ABC123',
    'https://127.0.0.1:3070/api/rooms/ABC123',
    '/\\evil.example/api/rooms/ABC123',
    '/api/rooms/ABC\nInjected: 1'
  ]) {
    assert.throws(() => resolveUpstreamTarget(target, backend), `must reject: ${JSON.stringify(target)}`);
  }

  let upstreamRequests = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamRequests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const port = await freePort();
  const app = createPublicDropApp({
    backendUrl: `http://127.0.0.1:${upstreamPort}`,
    distRoot: path.join(ROOT, 'frontend', 'dist')
  });
  const server = app.listen(port, '127.0.0.1');
  try {
    const normal = await fetch(`http://127.0.0.1:${port}/api/rooms/ABC123?view=1`);
    assert.equal(normal.status, 200);
    assert.equal(upstreamRequests, 1);
    const rawResponse = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(`GET http://evil.example/api/rooms/ABC123 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      socket.on('data', chunk => { data += chunk.toString(); });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('socket timeout')); });
    });
    assert.match(rawResponse, /^HTTP\/1\.1 400/);
    assert.equal(upstreamRequests, 1, 'absolute-form target must never reach the upstream');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
  }
}

async function publicNoteHeaders() {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-audit-data-'));
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-audit-store-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DUMPBOX_TEST_FIXTURE: '1',
      DUMPBOX_DATA_DIR: dataDir,
      DUMPBOX_STORAGE_DIR: storageDir,
      DUMPBOX_SESSION_SECRET: 'x'.repeat(64),
      HOST: '127.0.0.1',
      PORT: String(port)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(`backend exited ${child.exitCode}: ${stderr}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        ready = response.ok;
      } catch {}
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, `backend did not start: ${stderr}`);
    const response = await fetch(`http://127.0.0.1:${port}/dumpbox/api/public/note/invalid/open`, {
      method: 'POST'
    });
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    for (const dir of [dataDir, storageDir]) {
      try { fs.chmodSync(dir, 0o700); } catch {}
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

(async () => {
  let checks = 0;
  const check = (name, fn) => { fn(); checks++; console.log(`PASS ${name}`); };

  check('inline script escaping neutralises tags and ampersands', () => {
    const escaped = uploadRequestsDomain.escapeForScript('</script>&"');
    assert.ok(!escaped.includes('<') && !escaped.includes('>') && !escaped.includes('&'));
  });

  await withEnv({ DUMPBOX_CANONICAL_ORIGINS: ' https://allowed.example/ , https://second.example ' }, async () => {
    check('canonical origins parsed as exact scheme://host values', () => {
      assert.deepEqual(security.configuredCanonicalOrigins(), [
        'https://allowed.example', 'https://second.example'
      ]);
    });
    check('canonical origin allowlist accepts exact origin and rejects spoof', () => {
      let nextCalled = false;
      const allowed = fakeRes();
      security.sameOriginMutations(
        fakeReq({ secure: true, headers: { origin: 'https://allowed.example' } }),
        allowed,
        () => { nextCalled = true; }
      );
      assert.equal(nextCalled, true);
      const denied = fakeRes();
      security.sameOriginMutations(
        fakeReq({ secure: true, headers: { origin: 'https://evil.example' } }),
        denied,
        () => { throw new Error('spoofed origin accepted'); }
      );
      assert.equal(denied.statusCode, 403);
    });
  });

  await withEnv({ DUMPBOX_COOKIE_SECURE: '1', DUMPBOX_HSTS_INCLUDE_SUBDOMAINS: '1' }, () => {
    check('HSTS opt-in adds includeSubDomains', () => {
      const res = fakeRes();
      security.securityHeaders({}, res, () => {});
      assert.match(res.headers['strict-transport-security'], /includeSubDomains/);
    });
  });

  await publicDropHeaders();
  checks++;
  console.log('PASS public drop strips dangerous headers and forwarding chains');

  await publicDropRequestValidation();
  checks++;
  console.log('PASS public drop rejects absolute-form, protocol-relative and cross-origin targets');

  await publicNoteHeaders();
  checks++;
  console.log('PASS global security headers send no-referrer on public note responses');

  console.log(`Extended URL security checks passed: ${checks}`);
  process.exit(0);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
