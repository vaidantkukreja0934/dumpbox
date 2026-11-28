#!/usr/bin/env node
/* Residual verification: every preview surface must sandbox attacker-chosen active MIME types. */
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'residual-mime-'));
const DATA = path.join(TMP, 'data');
const STORAGE = path.join(TMP, 'storage');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(STORAGE, { recursive: true });
const children = [];
let passed = 0;
const pass = name => { passed++; console.log('PASS ' + name); };
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function call(base, route, { method = 'GET', json, cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (json !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  if (!['GET', 'HEAD'].includes(method) && !h.Origin) h.Origin = base;
  const r = await fetch(base + route, { method, headers: h, body: json === undefined ? body : JSON.stringify(json), redirect: 'manual' });
  const text = await r.text();
  let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  return { status: r.status, body: parsed, text, headers: r.headers,
    cookie: set.length ? set.map(c => c.split(';')[0]).join('; ') : null };
}
const sandbox = (res, frame = 'DENY') => {
  const csp = (res.headers.get('content-security-policy') || '').toLowerCase();
  assert.match(csp, /sandbox/, 'expected sandbox CSP');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/, 'same-origin app framing must be permitted');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), frame);
};

(async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir: DATA, storageDir: STORAGE });
  const log = path.join(TMP, 'backend.log');
  const out = fs.openSync(log, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    cwd: ROOT, stdio: ['ignore', out, out],
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DUMPBOX_DATA_DIR: DATA, DUMPBOX_STORAGE_DIR: STORAGE,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url') }
  });
  children.push(child);
  for (let i = 0; i < 120; i++) { try { if ((await fetch(base + '/api/session')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }

  const setup = await call(base, '/api/setup', { method: 'POST', json: { username: 'residualmime', password: 'pw-residual-mime' } });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const cookie = setup.cookie;
  const db = new Database(path.join(DATA, 'dumpbox.db'));

  // Attacker-chosen MIME values, including XML/script/PDF families and a misleading-extension case.
  const cases = [
    ['html.html', 'text/html'],
    ['xhtml.xhtml', 'application/xhtml+xml'],
    ['svg.svg', 'image/svg+xml'],
    ['js.js', 'application/javascript'],
    ['js-text.js', 'text/javascript'],
    ['ecma.js', 'application/ecmascript'],
    ['ecma-text.js', 'text/ecmascript'],
    ['xjs.js', 'application/x-javascript'],
    ['vbs.txt', 'text/vbscript'],
    ['mixed.txt', 'multipart/x-mixed-replace'],
    ['xml.xml', 'application/xml'],
    ['atom.xml', 'application/atom+xml'],
    ['xsl.xsl', 'application/xslt+xml'],
    ['doc.pdf', 'application/pdf'],
    ['mismatch.pdf', 'text/html'],
    ['mismatch.png', 'application/xml'],
    ['mismatch.txt', 'text/javascript'],
    ['notes.txt', 'text/plain'],
    ['image.png', 'image/png'],
    ['data.json', 'application/json']
  ];
  for (const [name, mime] of cases) {
    const form = new FormData();
    form.append('files', new Blob([`<payload>${name}</payload>`], { type: mime }), name);
    const res = await call(base, '/api/v1/files', { method: 'POST', cookie, body: form });
    assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
  }
  const rows = db.prepare('SELECT id,original_name,mime FROM files ORDER BY id').all();
  assert.equal(rows.length, cases.length);
  const byName = Object.fromEntries(rows.map(r => [r.original_name, r]));
  for (const [name, mime] of cases) assert.equal(byName[name].mime, mime, `${name} stored MIME`);
  db.prepare("UPDATE files SET folder=''").run();

  const cred = await call(base, '/api/v1/webdav/credentials', { method: 'POST', cookie, json: { label: 'residual-mime' } });
  assert.equal(cred.status, 201, JSON.stringify(cred.body));
  const cp = cred.body.data || cred.body;
  const davAuth = 'Basic ' + Buffer.from(`${cp.username}:${cp.token}`).toString('base64');
  const dav = (name, headers = {}) => fetch(`${base}/webdav/${name}`, { headers: { authorization: davAuth, ...headers }, redirect: 'manual' });

  const shares = {};
  for (const [name] of cases) {
    const res = await call(base, '/api/v1/shares', { method: 'POST', cookie, json: { fileId: byName[name].id } });
    assert.ok([200, 201].includes(res.status), `${name}: ${JSON.stringify(res.body)}`);
    const data = res.body.data || res.body;
    shares[name] = (data.url || '').split('/').pop() || data.token || data.share?.token;
  }

  const active = ['html.html', 'xhtml.xhtml', 'svg.svg', 'js.js', 'js-text.js', 'ecma.js', 'ecma-text.js', 'xjs.js',
    'vbs.txt', 'mixed.txt', 'xml.xml', 'atom.xml', 'xsl.xsl', 'doc.pdf', 'mismatch.pdf', 'mismatch.png', 'mismatch.txt'];
  const safe = ['notes.txt', 'image.png', 'data.json'];

  for (const name of active) {
    const pub = await call(base, `/api/public/share/${shares[name]}/preview`);
    assert.equal(pub.status, 200, `${name} public: ${JSON.stringify(pub.body)}`);
    sandbox(pub, 'SAMEORIGIN');
    const legacy = await call(base, `/api/files/${byName[name].id}/preview`, { cookie });
    assert.equal(legacy.status, 200, `${name} /api/files: ${JSON.stringify(legacy.body)}`);
    sandbox(legacy, 'SAMEORIGIN');
    const v1 = await call(base, `/api/v1/files/${byName[name].id}/preview`, { cookie });
    assert.equal(v1.status, 200, `${name} /api/v1: ${JSON.stringify(v1.body)}`);
    sandbox(v1, 'SAMEORIGIN');
    const web = await dav(name);
    assert.equal(web.status, 200, `${name} WebDAV: ${web.status}`);
    sandbox(web);
  }
  pass(`${active.length} active MIME types are sandboxed on public, legacy, v1 and WebDAV preview surfaces`);

  for (const name of safe) {
    const pub = await call(base, `/api/public/share/${shares[name]}/preview`);
    assert.equal(pub.status, 200, `${name} public`);
    assert.doesNotMatch((pub.headers.get('content-security-policy') || ''), /sandbox/, `${name} public must stay usable`);
    assert.equal(pub.headers.get('x-frame-options'), 'SAMEORIGIN');
  }
  pass('ordinary text, image and JSON previews remain usable without sandbox CSP');

  // Room preview is the fifth surface. Create a room, upload an XML payload, and assert sandbox.
  const room = await call(base, '/api/rooms/create', { method: 'POST', cookie, json: { hours: 24 } });
  assert.equal(room.status, 200, JSON.stringify(room.body));
  const code = room.body.code;
  assert.ok(code);
  const roomForm = new FormData();
  roomForm.append('files', new Blob(['<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform"/>'], { type: 'application/xslt+xml' }), 'room.xsl');
  const roomUpload = await call(base, `/api/rooms/${code}/upload`, { method: 'POST', body: roomForm });
  assert.equal(roomUpload.status, 200, JSON.stringify(roomUpload.body));
  const roomRow = db.prepare('SELECT id FROM drop_room_files WHERE original_name=?').get('room.xsl');
  assert.ok(roomRow);
  const roomPreview = await call(base, `/api/rooms/${code}/files/${roomRow.id}/preview`);
  assert.equal(roomPreview.status, 200, JSON.stringify(roomPreview.body));
  sandbox(roomPreview, 'SAMEORIGIN');
  pass('Drop Room preview applies the same sandbox CSP to XML active content');

  // Malformed / parameterised MIME: no header injection and safe fallback.
  db.prepare("UPDATE files SET mime=? WHERE id=?").run('text/html; charset=utf-8', byName['notes.txt'].id);
  const param = await call(base, `/api/public/share/${shares['notes.txt']}/preview`);
  assert.equal(param.status, 200);
  sandbox(param, 'SAMEORIGIN');
  db.prepare("UPDATE files SET mime=? WHERE id=?").run('text/html\r\nX-Evil:1', byName['notes.txt'].id);
  const injected = await call(base, `/api/public/share/${shares['notes.txt']}/preview`);
  assert.equal(injected.status, 200);
  assert.equal(injected.headers.get('x-evil'), null, 'CRLF in stored MIME must not inject headers');
  assert.match(injected.headers.get('content-type') || '', /octet-stream/, 'malformed MIME must fall back to octet-stream');
  assert.doesNotMatch((injected.headers.get('content-security-policy') || ''), /sandbox/, 'malformed MIME is not treated as HTML');
  pass('parameterised MIME is sandboxed; CRLF MIME cannot inject headers');

  // Range responses keep security headers on active content.
  const ranged = await dav('xml.xml', { Range: 'bytes=0-7' });
  assert.equal(ranged.status, 206);
  sandbox(ranged);
  assert.match(ranged.headers.get('content-range') || '', /bytes 0-7\//);
  pass('206 range responses retain CSP, frame denial and nosniff');

  // Built bundle parity for both iframe sites.
  const assetsDir = path.join(ROOT, 'frontend/dist/assets');
  const bundleName = fs.readdirSync(assetsDir).find(name => /^main-.*\.js$/.test(name));
  assert.ok(bundleName, 'built main bundle not found');
  const bundle = fs.readFileSync(path.join(assetsDir, bundleName), 'utf8');
  assert.match(bundle, /title:"Preview",sandbox:"",referrerPolicy:"no-referrer"/);
  assert.match(bundle, /iframe",\{[^}]*title:[A-Za-z_$][\w$]*\.original_name,sandbox:"",referrerPolicy:"no-referrer"/);
  pass('built bundle carries sandbox attributes on public and authenticated preview iframes');

  db.close();
  console.log(`\n${passed} residual MIME security checks passed.`);
})().catch(error => { console.error('FAIL ' + (error.stack || error.message)); process.exitCode = 1; }).finally(async () => {
  for (const child of children) if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  try { execFileSync('chmod', ['-R', 'u+rwX', TMP]); } catch {}
  fs.rmSync(TMP, { recursive: true, force: true });
});
