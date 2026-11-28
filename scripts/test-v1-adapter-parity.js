#!/usr/bin/env node
// v1 vs legacy adapter-family behavioral parity + SSE event-stream verification.
// Runs against a disposable isolated backend; never touches production.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer(); server.unref();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function makeClient(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) {
        headers.Origin = base;
      }
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : init.body,
        signal: init.signal || AbortSignal.timeout(15000),
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text, headers: response.headers };
    },
  };
}

// v1 responses are wrapped in {data}; legacy responses are flat.
const unwrap = (body, v1) => (v1 ? (body && body.data !== undefined ? body.data : body) : body);

let passed = 0;
let failed = 0;
function check(label, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed += 1; console.log(`PASS ${label}`); })
    .catch(error => { failed += 1; console.log(`FAIL ${label}: ${error && error.message}`); });
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-v1-parity-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });

  let admin, u1, u2, u3;
  try {
    let ready = false;
    for (let i = 0; i < 120; i++) {
      try { if ((await fetch(`${base}/api/v1/session`)).ok) { ready = true; break; } } catch {}
      if (child.exitCode !== null) throw new Error(`Isolated server exited early: ${logs}`);
      await pause(100);
    }
    assert.ok(ready, `Isolated server did not start: ${logs}`);

    admin = makeClient(base);
    await admin.request('POST', '/api/setup', { username: 'parityadmin', password: 'parity-admin-pass-1' });
    const adminLogin = await admin.request('POST', '/api/login', { username: 'parityadmin', password: 'parity-admin-pass-1' });
    assert.equal(adminLogin.status, 200);

    for (const [username, password] of [['parityu1', 'parity-u1-pass-1'], ['parityu2', 'parity-u2-pass-1'], ['parityu3', 'parity-u3-pass-1']]) {
      const created = await admin.request('POST', '/api/admin/users', { username, password, quotaGb: 5 });
      assert.equal(created.status, 200, `create ${username}: ${created.text}`);
    }
    u1 = makeClient(base); u2 = makeClient(base); u3 = makeClient(base);
    assert.equal((await u1.request('POST', '/api/login', { username: 'parityu1', password: 'parity-u1-pass-1' })).status, 200);
    assert.equal((await u2.request('POST', '/api/login', { username: 'parityu2', password: 'parity-u2-pass-1' })).status, 200);
    const disabledPatch = await admin.request('PATCH', '/api/admin/users/4', { enabled: false });
    assert.equal(disabledPatch.status, 200);
    const u3Login = await u3.request('POST', '/api/login', { username: 'parityu3', password: 'parity-u3-pass-1' });
    assert.equal(u3Login.status, 401, 'disabled user must not log in');

    /* ---------------- Notes family ---------------- */
    let u1Note;
    await check('notes: create + read + update parity (v1 vs legacy)', async () => {
      const a = await u1.request('POST', '/api/notes', { title: 'parity-a', body: 'hello' });
      const b = await u1.request('POST', '/api/v1/notes', { title: 'parity-b', body: 'world' });
      assert.equal(a.status, 201); assert.equal(b.status, 201);
      const aNote = a.body.note, bNote = unwrap(b.body, true).note;
      assert.ok(aNote.id && bNote.id);
      const ga = await u1.request('GET', `/api/notes/${aNote.id}`);
      const gb = await u1.request('GET', `/api/v1/notes/${bNote.id}`);
      assert.equal(ga.status, 200); assert.equal(gb.status, 200);
      assert.equal(ga.body.note.title, 'parity-a');
      assert.equal(unwrap(gb.body, true).note.title, 'parity-b');
      const pa = await u1.request('PUT', `/api/notes/${aNote.id}`, { title: 'parity-a2', baseRevision: ga.body.note.revision });
      const pb = await u1.request('PUT', `/api/v1/notes/${bNote.id}`, { title: 'parity-b2', baseRevision: unwrap(gb.body, true).note.revision });
      assert.equal(pa.status, 200); assert.equal(pb.status, 200);
      assert.equal((await u1.request('GET', `/api/notes/${aNote.id}`)).body.note.title, 'parity-a2');
      assert.equal(unwrap((await u1.request('GET', `/api/v1/notes/${bNote.id}`)).body, true).note.title, 'parity-b2');
      u1Note = aNote.id;
    });

    await check('notes: cross-user read is 404 on both paths', async () => {
      const a = await u2.request('GET', `/api/notes/${u1Note}`);
      const b = await u2.request('GET', `/api/v1/notes/${u1Note}`);
      assert.equal(a.status, 404); assert.equal(b.status, 404);
    });

    await check('notes: malformed update is 400 on both paths', async () => {
      const a = await u1.request('PUT', `/api/notes/${u1Note}`, {});
      const b = await u1.request('PUT', `/api/v1/notes/${u1Note}`, {});
      assert.equal(a.status, 400); assert.equal(b.status, 400);
    });

    await check('notes: mutation without Origin is 403 on both paths', async () => {
      const a = await u1.request('POST', '/api/notes', { title: 'x', body: 'y' }, { omitOrigin: true });
      const b = await u1.request('POST', '/api/v1/notes', { title: 'x', body: 'y' }, { omitOrigin: true });
      assert.equal(a.status, 403); assert.equal(b.status, 403);
    });

    /* ---------------- Local files family (admin-only) ---------------- */
    await check('local-files: non-admin is 403 on both paths', async () => {
      const a = await u1.request('GET', '/api/local-files/roots');
      const b = await u1.request('GET', '/api/v1/local-files/roots');
      assert.equal(a.status, 403); assert.equal(b.status, 403);
    });

    await check('local-files: roots parity + browse invalid root 404 on both paths', async () => {
      const a = await admin.request('GET', '/api/local-files/roots');
      const b = await admin.request('GET', '/api/v1/local-files/roots');
      assert.equal(a.status, 200); assert.equal(b.status, 200);
      assert.deepEqual(a.body.roots.map(r => r.id), unwrap(b.body, true).roots.map(r => r.id));
      const rootId = a.body.roots[0].id;
      const ba = await admin.request('GET', `/api/local-files/browse?root=${rootId}&path=missing`);
      const bb = await admin.request('GET', `/api/v1/local-files/browse?root=${rootId}&path=missing`);
      assert.equal(ba.status, 404); assert.equal(bb.status, 404);
    });

    await check('local-files: import of missing source is 404 on both paths', async () => {
      const rootId = (await admin.request('GET', '/api/local-files/roots')).body.roots[0].id;
      const a = await admin.request('POST', '/api/local-files/import', { root: rootId, path: 'does-not-exist.bin' });
      const b = await admin.request('POST', '/api/v1/local-files/import', { root: rootId, path: 'does-not-exist.bin' });
      assert.equal(a.status, 404); assert.equal(b.status, 404);
    });

    /* ---------------- Rooms family (dual-registered routes) ---------------- */
    let roomCode;
    await check('rooms: create + owner delete parity via v1 route', async () => {
      const created = await u1.request('POST', '/api/rooms/create', { hours: 24 });
      assert.equal(created.status, 200);
      roomCode = created.body.code;
      assert.ok(/^[A-HJ-NP-Z2-9]{6}$/.test(roomCode));
      const deleted = await u1.request('DELETE', `/api/v1/rooms/${roomCode}`);
      assert.equal(deleted.status, 200);
      assert.equal(unwrap(deleted.body, true).ok, true);
      const gone = await u1.request('DELETE', `/api/v1/rooms/${roomCode}`);
      assert.equal(gone.status, 404);
    });

    await check('rooms: non-owner delete is 403 via both routes', async () => {
      const created = await u1.request('POST', '/api/rooms/create', { hours: 24 });
      const code = created.body.code;
      const a = await u2.request('DELETE', `/api/rooms/${code}`);
      const b = await u2.request('DELETE', `/api/v1/rooms/${code}`);
      assert.equal(a.status, 403); assert.equal(b.status, 403);
      const cleanup = await u1.request('DELETE', `/api/v1/rooms/${code}`);
      assert.equal(cleanup.status, 200);
    });

    await check('rooms: missing file delete is 404 via both routes', async () => {
      const created = await u1.request('POST', '/api/rooms/create', { hours: 24 });
      const code = created.body.code;
      const a = await u1.request('DELETE', `/api/rooms/${code}/files/99999`);
      const b = await u1.request('DELETE', `/api/v1/rooms/${code}/files/99999`);
      assert.equal(a.status, 404); assert.equal(b.status, 404);
      const cleanup = await u1.request('DELETE', `/api/v1/rooms/${code}`);
      assert.equal(cleanup.status, 200);
    });

    /* ---------------- Public upload requests family ---------------- */
    let reqToken, reqTokenPassword;
    await check('upload-requests: public GET parity + owner list parity', async () => {
      const created = await u1.request('POST', '/api/upload-requests', { expiresInHours: 24 });
      assert.equal(created.status, 201);
      reqToken = created.body.request.token;
      const a = await fetch(`${base}/api/public/upload-requests/${reqToken}`);
      const b = await fetch(`${base}/api/v1/public/upload-requests/${reqToken}`);
      assert.equal(a.status, 200); assert.equal(b.status, 200);
      const ja = await a.json(), jb = await b.json();
      assert.equal(ja.passwordRequired, unwrap(jb, true).passwordRequired);
      const la = await u1.request('GET', '/api/upload-requests');
      const lb = await u1.request('GET', '/api/v1/upload-requests');
      assert.equal(la.status, 200); assert.equal(lb.status, 200);
      assert.equal(la.body.requests[0].token, unwrap(lb.body, true)[0].token);

      const withPassword = await u1.request('POST', '/api/upload-requests', { expiresInHours: 24, password: 'guest-pass-123' });
      assert.equal(withPassword.status, 201);
      reqTokenPassword = withPassword.body.request.token;
    });

    await check('upload-requests: guest upload lands in owner files via both routes', async () => {
      const before = await u1.request('GET', '/api/files');
      const files = new FormData();
      files.append('files', new Blob([Buffer.from('guest-upload-parity')], { type: 'text/plain' }), 'guest.bin');
      const a = await fetch(`${base}/api/public/upload-requests/${reqToken}/files`, { method: 'POST', body: files });
      const files2 = new FormData();
      files2.append('files', new Blob([Buffer.from('guest-upload-parity-v1')], { type: 'text/plain' }), 'guest-v1.bin');
      const b = await fetch(`${base}/api/v1/public/upload-requests/${reqToken}/files`, { method: 'POST', body: files2 });
      assert.equal(a.status, 200); assert.equal(b.status, 200);
      const after = await u1.request('GET', '/api/files');
      const names = after.body.map(f => f.original_name);
      assert.ok(names.includes('guest.bin'));
      assert.ok(names.includes('guest-v1.bin'));
      assert.equal(after.body.length - before.body.length, 2);
    });

    await check('upload-requests: password gate on both routes', async () => {
      const fd = new FormData();
      fd.append('files', new Blob([Buffer.from('x')]), 'x.bin');
      const noPw = await fetch(`${base}/api/public/upload-requests/${reqTokenPassword}/files`, { method: 'POST', body: fd });
      const fd2 = new FormData();
      fd2.append('files', new Blob([Buffer.from('x')]), 'x.bin');
      const noPw2 = await fetch(`${base}/api/v1/public/upload-requests/${reqTokenPassword}/files`, { method: 'POST', body: fd2 });
      assert.equal(noPw.status, 401); assert.equal(noPw2.status, 401);
      const good = new FormData();
      good.append('files', new Blob([Buffer.from('ok')]), 'ok.bin');
      const goodRes = await fetch(`${base}/api/public/upload-requests/${reqTokenPassword}/files`, { method: 'POST', headers: { 'X-Upload-Password': 'guest-pass-123' }, body: good });
      assert.equal(goodRes.status, 200);
    });

    await check('upload-requests: expired request is 404/410 on both routes', async () => {
      const db = new Database(path.join(data, 'dumpbox.db'));
      db.prepare("UPDATE upload_requests SET expires_at=datetime('now','-1 day') WHERE token=?").run(reqToken);
      db.close();
      const a = await fetch(`${base}/api/public/upload-requests/${reqToken}`);
      const b = await fetch(`${base}/api/v1/public/upload-requests/${reqToken}`);
      assert.equal(a.status, 404); assert.equal(b.status, 404);
    });

    /* ---------------- LocalDrop family (light parity) ---------------- */
    await check('localdrop: config/get parity', async () => {
      const a = await u1.request('GET', '/api/local/config');
      const b = await u1.request('GET', '/api/v1/local/config');
      assert.equal(a.status, 200); assert.equal(b.status, 200);
      assert.deepEqual(Object.keys(a.body).sort(), Object.keys(unwrap(b.body, true)).sort());
    });

    await check('localdrop: create/join/signal/poll/leave status parity', async () => {
      const hostPeer = 'parity-host-peer'; const guestPeer = 'parity-guest-peer';
      // Each route gets its own room so both sides exercise an equally fresh join.
      const cA = await u1.request('POST', '/api/local/create', { peerId: hostPeer });
      const cB = await u1.request('POST', '/api/v1/local/create', { peerId: hostPeer });
      assert.equal(cA.status, 200); assert.equal(cB.status, 200);
      const cBData = unwrap(cB.body, true);
      const jA = await u2.request('POST', '/api/local/join', { code: cA.body.code, peerId: guestPeer });
      const jB = await u2.request('POST', '/api/v1/local/join', { code: cBData.code, peerId: guestPeer });
      assert.equal(jA.status, jB.status);
      assert.equal(jA.body.ok, unwrap(jB.body, true).ok);
      const sA = await u1.request('POST', '/api/local/signal', { code: cA.body.code, peerId: hostPeer, to: guestPeer, type: 'offer', data: {} }, { headers: { 'x-peer-token': cA.body.peerToken } });
      const sB = await u1.request('POST', '/api/v1/local/signal', { code: cBData.code, peerId: hostPeer, to: guestPeer, type: 'offer', data: {} }, { headers: { 'x-peer-token': cBData.peerToken } });
      assert.equal(sA.status, sB.status);
      assert.equal(sA.body.ok, unwrap(sB.body, true).ok);
      const pA = await u2.request('GET', `/api/local/poll?code=${cA.body.code}`, undefined, { headers: { 'x-peer-token': jA.body.peerToken } });
      const pB = await u2.request('GET', `/api/v1/local/poll?code=${cBData.code}`, undefined, { headers: { 'x-peer-token': unwrap(jB.body, true).peerToken } });
      assert.equal(pA.status, pB.status);
      assert.equal(pA.body.ok, unwrap(pB.body, true).ok);
      const lA = await u2.request('POST', '/api/local/leave', { code: cA.body.code }, { headers: { 'x-peer-token': jA.body.peerToken } });
      const lB = await u2.request('POST', '/api/v1/local/leave', { code: cBData.code }, { headers: { 'x-peer-token': unwrap(jB.body, true).peerToken } });
      assert.equal(lA.status, lB.status);
    });

    /* ---------------- SSE event streams ---------------- */
    await check('sse: anonymous access rejected on legacy and v1', async () => {
      const a = await fetch(`${base}/api/events`);
      const b = await fetch(`${base}/api/v1/events`);
      assert.equal(a.status, 401); assert.equal(b.status, 401);
    });

    await check('sse: authorized stream headers + retry frame on both routes', async () => {
      for (const route of ['/api/events', '/api/v1/events']) {
        const ac = new AbortController();
        const response = await fetch(base + route, { headers: { cookie: u1.cookie }, signal: ac.signal });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        assert.equal(response.headers.get('cache-control'), 'private, no-cache, no-store, no-transform');
        const reader = response.body.getReader();
        const { value } = await reader.read();
        const chunk = Buffer.from(value).toString('utf8');
        assert.ok(chunk.includes('retry: 3000'), `retry frame missing on ${route}`);
        ac.abort();
        await pause(50);
      }
    });

    await check('sse: events are scoped to the owning user and carry no secrets', async () => {
      const ac = new AbortController();
      const stream = await fetch(`${base}/api/v1/events`, { headers: { cookie: u1.cookie }, signal: ac.signal });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      let captured = '';
      const readLoop = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          captured += Buffer.from(value).toString('utf8');
          if (captured.includes('change')) break;
        }
      })();
      // Trigger a user-scoped event: u1 creates a note.
      await u1.request('POST', '/api/notes', { title: 'sse-trigger', body: 'x' });
      await Promise.race([readLoop, pause(4000)]);
      ac.abort();
      assert.ok(captured.includes('event: change'), `no change event captured on u1 stream (${JSON.stringify(captured.slice(0, 120))})`);
      const dataLine = captured.split('\n').find(line => line.startsWith('data: '));
      assert.ok(dataLine, 'data frame missing');
      const payload = JSON.parse(dataLine.slice(6));
      assert.equal(payload.kind, 'notes');
      assert.ok(Number.isFinite(payload.t));

      const ac2 = new AbortController();
      const stream2 = await fetch(`${base}/api/v1/events`, { headers: { cookie: u2.cookie }, signal: ac2.signal });
      let captured2 = '';
      const reader2 = stream2.body.getReader();
      const readLoop2 = (async () => {
        for (;;) {
          const { done, value } = await reader2.read();
          if (done) break;
          captured2 += Buffer.from(value).toString('utf8');
        }
      })();
      await Promise.race([readLoop2, pause(1500)]);
      ac2.abort();
      assert.ok(!captured2.includes('event: change'), 'u2 stream received u1-private event');
      const sensitive = ['refreshToken', 'refresh_token', 'password', 'secret', '/home/', 'dumpbox.db', 'tailnet', 'ts.net'];
      for (const needle of sensitive) assert.ok(!captured.includes(needle), `sensitive token surfaced in SSE payload: ${needle}`);
    });

    // Server must remain healthy after streams abort.
    await check('sse: server healthy after stream cleanup', async () => {
      const health = await fetch(`${base}/api/v1/session`);
      assert.equal(health.status, 200);
    });
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nv1 adapter parity + SSE: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
