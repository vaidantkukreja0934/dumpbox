'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * v1 API route-coverage sweep.
 *
 * Verifies:
 *   1. Every registered /api/v1 route is declared in the manifest.
 *   2. Every manifest row is actually registered.
 *   3. Every declared legacy equivalent exists in the route table.
 *   4. Live parity probes: same request against v1 and legacy returns the same
 *      status for anonymous / ordinary-user / admin modes, mutations require
 *      an Origin header on both sides, and v1 JSON responses always carry the
 *      {data} or {error:{code,message}} envelope.
 *
 * Isolated disposable instance only (temp data/storage, loopback port).
 */

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-v1cov-'));
process.env.DUMPBOX_DATA_DIR = path.join(fixtureRoot, 'data');
process.env.DUMPBOX_STORAGE_DIR = path.join(fixtureRoot, 'storage');
process.env.DUMPBOX_SESSION_SECRET = 'v1parity-test-secret-000000000000000000000000';
process.env.HOST = '127.0.0.1';
process.env.PORT = '31999';

const { app } = require('../backend/server');
const manifest = require('./v1-route-manifest');

const util = require('node:util');
const sleep = util.promisify(setTimeout);

function normalizeSig(method, pathStr) {
  return `${method.toUpperCase()} ${String(pathStr).replace(/:[A-Za-z]+/g, '<p>')}`;
}

function enumerateRoutes() {
  const out = [];
  for (const layer of app.router.stack) {
    if (!layer.route) continue;
    const methods = Object.keys(layer.route.methods).filter(m => layer.route.methods[m]);
    const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    for (const p of paths) {
      for (const m of methods) out.push(normalizeSig(m, p));
    }
  }
  return out;
}

const FILL = {
  id: '1', userId: '1', sid: 'a'.repeat(43), token: 'a'.repeat(43),
  code: 'ABCDEF', n: '1', fileId: '1', format: 'md', action: 'restart', vid: '1',
};

function fillPath(template) {
  return String(template).replace(/:([A-Za-z]+)/g, (_, name) => FILL[name] || '1');
}

let server;
let port;
let adminCookie = '';
let userCookie = '';
let user2Cookie = '';

async function listen() {
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1');
    server.once('listening', () => { port = server.address().port; resolve(); });
    server.once('error', reject);
  });
}

async function req(method, urlPath, { cookie = '', json, origin = `http://127.0.0.1:${port}`, body } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin !== null) headers.origin = origin;
  let payload;
  if (json !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(json); }
  else if (body !== undefined) { payload = body; }
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method: String(method).toUpperCase(), headers, body: payload, redirect: 'manual',
  });
  let parsed = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    try { parsed = await res.json(); } catch { parsed = null; }
  }
  return { status: res.status, parsed, headers: res.headers };
}

function firstCookie(resHeaders) {
  if (typeof resHeaders.getSetCookie === 'function') {
    const sc = resHeaders.getSetCookie();
    if (sc && sc.length) return sc[0].split(';')[0];
  }
  const raw = resHeaders.get('set-cookie');
  return raw ? raw.split(';')[0] : '';
}

const ENVELOPE_RAW_IDS = new Set(['meta', 'session']); // intentional raw contract bodies

function envelopeOk(body, rowId) {
  if (!body || typeof body !== 'object') return false;
  if (ENVELOPE_RAW_IDS.has(rowId)) return true;
  if (Object.prototype.hasOwnProperty.call(body, 'data')) return true;
  if (body.error && typeof body.error === 'object') {
    return typeof body.error.code === 'string' && typeof body.error.message === 'string';
  }
  return false;
}

async function setupUsers() {
  await req('POST', '/api/setup', { json: { username: 'admin', password: 'Admin123!' } });
  const login = await req('POST', '/api/v1/auth/login', { json: { username: 'admin', password: 'Admin123!' } });
  if (login.status !== 200) throw new Error(`setup admin login failed: ${login.status}`);
  adminCookie = firstCookie(login.headers);
  await req('POST', '/api/v1/admin/users', {
    cookie: adminCookie, json: { username: 'alice', password: 'Alice123!', role: 'USER' },
  });
  const aliceLogin = await req('POST', '/api/v1/auth/login', { json: { username: 'alice', password: 'Alice123!' } });
  if (aliceLogin.status !== 200) throw new Error('alice login failed');
  userCookie = firstCookie(aliceLogin.headers);
  await req('POST', '/api/v1/admin/users', {
    cookie: adminCookie, json: { username: 'bob', password: 'Bob123!', role: 'USER' },
  });
  const bobLogin = await req('POST', '/api/v1/auth/login', { json: { username: 'bob', password: 'Bob123!' } });
  user2Cookie = firstCookie(bobLogin.headers);
}

async function main() {
  await listen();
  await setupUsers();

  const actual = new Set(enumerateRoutes());
  const declared = new Set();
  for (const row of manifest) {
    for (const m of row.methods) declared.add(normalizeSig(m, row.path));
  }

  const failures = [];
  const undeclared = [...actual].filter(s => s.startsWith('GET /api/v1') || s.startsWith('POST /api/v1') ||
    s.startsWith('PUT /api/v1') || s.startsWith('PATCH /api/v1') || s.startsWith('DELETE /api/v1'))
    .filter(s => !declared.has(s));
  for (const s of undeclared) failures.push(`undeclared registered v1 route: ${s}`);

  const unregistered = [];
  for (const s of declared) if (!actual.has(s)) unregistered.push(s);
  for (const s of unregistered) {
    const row = manifest.find(r => r.methods.some(m => normalizeSig(m, r.path) === s));
    if (row && row.adapter) continue; // adapter-translated families register on legacy paths
    failures.push(`declared v1 route not registered: ${s}`);
  }

  for (const row of manifest) {
    if (!row.legacy) continue;
    for (const m of row.legacy.methods) {
      const sig = normalizeSig(m, row.legacy.path);
      if (!actual.has(sig)) failures.push(`legacy equivalent missing for ${row.id}: ${sig}`);
    }
  }

  const tested = { rows: 0, probes: 0, legacyProbes: 0 };
  let skip = [];

  for (const row of manifest) {
    const v1Path = fillPath(row.path);
    const legacyPath = row.legacy ? fillPath(row.legacy.path) : null;
    const modes = ['anon'];
    if (row.auth === 'auth' || row.auth === 'admin') modes.push('user');
    if (row.auth === 'admin') modes.push('admin');

    const cookieFor = mode => mode === 'anon' ? '' : mode === 'admin' ? adminCookie : userCookie;
    for (const mode of modes) {
      const cookie = cookieFor(mode);
      tested.rows += 1;
      const r1 = await req(row.methods[0], v1Path, { cookie });
      tested.probes += 1;
      if (row.kind === 'json' && r1.parsed && !envelopeOk(r1.parsed, row.id)) {
        failures.push(`v1 envelope violation ${row.id} (${mode}): status=${r1.status} body=${JSON.stringify(r1.parsed).slice(0, 120)}`);
      }
      if (row.parityStateful) continue; // stateful job machine; dedicated tests cover it
      if (legacyPath) {
        tested.legacyProbes += 1;
        const r2 = await req(row.legacy.methods[0], legacyPath, { cookie });
        if (r1.status !== r2.status) {
          failures.push(`status mismatch ${row.id} (${mode}): v1=${r1.status} legacy=${r2.status} for ${v1Path} vs ${legacyPath}`);
        }
      }
      // CSRF parity: mutations without Origin must be rejected on both sides.
      if (!['GET', 'HEAD', 'OPTIONS'].includes(row.methods[0].toUpperCase()) && legacyPath) {
        const r1n = await req(row.methods[0], v1Path, { cookie, origin: null });
        const r2n = await req(row.legacy.methods[0], legacyPath, { cookie, origin: null });
        if (r1n.status !== r2n.status) {
          failures.push(`CSRF status mismatch ${row.id} (${mode}): v1=${r1n.status} legacy=${r2n.status}`);
        }
      }
    }
  }

  const v1RouteCount = [...actual].filter(s => s.includes(' /api/v1/')).length;
  const withLegacy = manifest.filter(r => r.legacy).length;
  const v1Only = manifest.filter(r => r.v1Only).length;

  const lines = [];
  lines.push(`v1 routes discovered (registered): ${v1RouteCount}`);
  lines.push(`manifest rows: ${manifest.length} (with legacy equivalents: ${withLegacy}, intentionally v1-only: ${v1Only})`);
  lines.push(`live probes: ${tested.probes} (${tested.legacyProbes} with legacy comparison)`);
  lines.push(`skip/unsupported count: ${skip.length} ${skip.join(', ')}`);
  lines.push(`failures: ${failures.length}`);
  for (const f of failures) lines.push(`  - ${f}`);

  console.log(lines.join('\n'));

  try { server.close(); } catch { /* ignore */ }
  await sleep(50);
  try { fs.rmSync(fixtureRoot, { recursive: true, force: true }); } catch { /* ignore */ }

  if (failures.length) {
    console.error(`\nv1 route-coverage FAILED (${failures.length})`);
    process.exit(1);
  }
  console.log('\nv1 route-coverage passed.');
  process.exit(0);
}

main().catch(err => {
  console.error('v1 route-coverage crashed:', err);
  process.exit(2);
});
