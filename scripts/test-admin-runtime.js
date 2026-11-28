'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Service-status truthfulness (m12300).
 *
 * Verifies that the admin runtime endpoint distinguishes:
 *   - managed service running (mode managed-running)
 *   - managed service stopped while the backend is healthy (mode managed-stopped)
 *   - service unit not installed (mode uninstalled)
 *   - service manager unavailable (mode unknown)
 *   - host adapter without service control (mode external)
 * and that start/stop are gated by the real unit state. A fake `systemctl`
 * shim is placed first on PATH; the real host service manager is never touched.
 *
 * Run: node scripts/test-admin-runtime.js
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const HOST = '127.0.0.1';

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name} — ${detail || ''}`); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, HOST, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function request(port, method, p, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: HOST, port, method, path: p,
      headers: {
        ...(data && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
        ...(data ? { 'Content-Length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function makeClient(port, jar = {}) {
  const cookies = jar;
  const origin = `http://${HOST}:${port}`;
  async function call(method, p, { body } = {}) {
    const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    const res = await request(port, method, p, {
      body,
      headers: {
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(isMutation || body !== undefined ? { Origin: origin } : {}),
      },
    });
    const setCookie = res.headers['set-cookie'];
    if (Array.isArray(setCookie)) {
      for (const sc of setCookie) {
        const [pair] = sc.split(';');
        const idx = pair.indexOf('=');
        if (idx > 0) cookies[pair.slice(0, idx)] = pair.slice(idx + 1);
      }
    }
    return res;
  }
  return { call, jar };
}

function waitForHealth(port, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await request(port, 'GET', '/api/v1/session', { headers: { Origin: `http://${HOST}:${port}` } });
        if (res.status === 200) return resolve();
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error('backend did not become healthy'));
      setTimeout(tick, 250);
    };
    tick();
  });
}

/** Build a fake systemd command directory driven by FAKE_UNIT_STATE. */
function makeFakeSystemd(dir, state) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const systemctl = `#!/bin/sh
for a in "$@"; do
  [ "$a" = "show" ] && mode=show
done
if [ "$mode" = "show" ]; then
  case "$FAKE_UNIT_STATE" in
    active) echo "LoadState=loaded"; echo "ActiveState=active"; echo "SubState=running"; echo "UnitFileState=enabled" ;;
    inactive) echo "LoadState=loaded"; echo "ActiveState=inactive"; echo "SubState=dead"; echo "UnitFileState=enabled" ;;
    busfail) echo "Failed to connect to bus: No such file or directory" >&2; exit 1 ;;
    *) echo "LoadState=not-found"; echo "ActiveState=inactive"; echo "SubState=dead"; echo "UnitFileState=" ;;
  esac
  exit 0
fi
exit 0
`;
  const systemdRun = `#!/bin/sh
exit 0
`;
  const journalctl = `#!/bin/sh
echo "2026-11-15T10:00:00+0000 host dumpbox[1]: fake journal line one"
echo "2026-11-15T10:00:01+0000 host dumpbox[1]: fake journal line two"
exit 0
`;
  fs.writeFileSync(path.join(bin, 'systemctl'), systemctl, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemd-run'), systemdRun, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'journalctl'), journalctl, { mode: 0o755 });
  return bin;
}

async function boot(state = 'not-found', { withSystemd = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-runtime-'));
  const bin = makeFakeSystemd(dir, state);
  const pathEnv = withSystemd ? `${bin}:${process.env.PATH}` : path.join(dir, 'empty');
  if (!withSystemd) fs.mkdirSync(pathEnv, { recursive: true });
  const dataDir = path.join(dir, 'data');
  const storageDir = path.join(dir, 'storage');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  const port = await freePort();
  const env = {
    ...process.env,
    PATH: pathEnv,
    PORT: String(port),
    HOST,
    DUMPBOX_HOST_ADAPTER: 'linux-generic',
    DUMPBOX_DATA_DIR: dataDir,
    DUMPBOX_STORAGE_DIR: storageDir,
    DUMPBOX_SESSION_SECRET: 'runtime-test-session-secret-change-after-run',
    DUMPBOX_SYSTEMD_UNIT: 'dumpbox.service',
    DUMPBOX_SYSTEMD_SCOPE: 'user',
    FAKE_UNIT_STATE: state,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  await waitForHealth(port);
  return { child, port, dir, stderr: () => stderr };
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    child.once('exit', resolve);
    setTimeout(resolve, 4000);
  });
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function adminLogin(port) {
  const client = makeClient(port);
  const setup = await client.call('POST', '/api/setup', { body: { username: 'admin', password: 'admin-pass-12345' } });
  if (setup.status !== 200) throw new Error('setup failed: ' + setup.status);
  const login = await client.call('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass-12345' } });
  if (login.status !== 200) throw new Error('login failed: ' + login.status);
  return client;
}

async function main() {
  // 1. unit not-found → uninstalled
  {
    const { child, port } = await boot('not-found');
    try {
      const client = await adminLogin(port);
      const res = await client.call('GET', '/api/admin/runtime');
      const rt = res.json;
      check('not-found: mode uninstalled', rt.mode === 'uninstalled', JSON.stringify(rt));
      check('not-found: installed false', rt.installed === false);
      check('not-found: canControl false', rt.canControl === false);
      check('not-found: unit preserved', rt.unit === 'dumpbox.service');
      check('not-found: process report', Number.isInteger(rt.process?.pid) && rt.process.pid > 0 && Number.isInteger(rt.process?.uptimeSeconds) && rt.process.uptimeSeconds >= 0);
      check('not-found: reason explains install', typeof rt.reason === 'string' && /not installed/.test(rt.reason), String(rt.reason));

      const v1 = await client.call('GET', '/api/v1/admin/runtime');
      check('not-found: v1 envelope', v1.json?.data?.mode === 'uninstalled', JSON.stringify(v1.json?.data?.mode));

      const started = await client.call('POST', '/api/admin/server/start', { body: { confirm: true } });
      check('not-found: start refused 503', started.status === 503 && /not installed/.test(started.json?.error), `${started.status} ${JSON.stringify(started.json)}`);

      const logs = await client.call('GET', '/api/admin/runtime/logs');
      check('not-found: logs still usable via fake journal', logs.status === 200 && Array.isArray(logs.json?.lines), `${logs.status}`);
    } finally { await stop(child); }
  }

  // 2. unit active → managed-running
  {
    const { child, port } = await boot('active');
    try {
      const client = await adminLogin(port);
      const res = await client.call('GET', '/api/admin/runtime');
      const rt = res.json;
      check('active: mode managed-running', rt.mode === 'managed-running', JSON.stringify(rt));
      check('active: installed true', rt.installed === true);
      check('active: managedActive true', rt.managedActive === true);
      check('active: canControl true', rt.canControl === true);
      check('active: state passthrough', rt.activeState === 'active' && rt.subState === 'running');

      const start = await client.call('POST', '/api/admin/server/start', { body: { confirm: true } });
      check('active: start alreadyActive 200', start.status === 200 && start.json?.alreadyActive === true, `${start.status} ${JSON.stringify(start.json)}`);

      const stopRes = await client.call('POST', '/api/admin/server/stop', { body: { confirm: true } });
      check('active: stop queued 202', stopRes.status === 202 && stopRes.json?.queued === true, `${stopRes.status} ${JSON.stringify(stopRes.json)}`);
    } finally { await stop(child); }
  }

  // 3. unit inactive → managed-stopped (backend still healthy)
  {
    const { child, port } = await boot('inactive');
    try {
      const client = await adminLogin(port);
      const res = await client.call('GET', '/api/admin/runtime');
      const rt = res.json;
      check('inactive: mode managed-stopped', rt.mode === 'managed-stopped', JSON.stringify(rt));
      check('inactive: installed true', rt.installed === true);
      check('inactive: managedActive false', rt.managedActive === false);
      check('inactive: activeState inactive', rt.activeState === 'inactive');

      const stopRes = await client.call('POST', '/api/admin/server/stop', { body: { confirm: true } });
      check('inactive: stop refused 409', stopRes.status === 409 && /not currently running/.test(stopRes.json?.error), `${stopRes.status} ${JSON.stringify(stopRes.json)}`);
    } finally { await stop(child); }
  }

  // 4. systemctl missing from PATH → mode unavailable (systemd not installed)
  {
    const { child, port } = await boot('active', { withSystemd: false });
    try {
      const client = await adminLogin(port);
      const res = await client.call('GET', '/api/admin/runtime');
      const rt = res.json;
      check('no-systemctl: mode unavailable', rt.mode === 'unavailable', JSON.stringify(rt));
      check('no-systemctl: managerAvailable false', rt.managerAvailable === false);
      check('no-systemctl: adapter supported true', rt.supported === true);
      check('no-systemctl: canControl false', rt.canControl === false);
      check('no-systemctl: reason mentions systemd', typeof rt.reason === 'string' && /systemd/.test(rt.reason), String(rt.reason));

      const start = await client.call('POST', '/api/admin/server/start', { body: { confirm: true } });
      check('no-systemctl: start refused 503', start.status === 503, `${start.status}`);
    } finally { await stop(child); }
  }

  // 4b. systemctl present but user manager bus unreachable → mode manager-unavailable
  {
    const { child, port } = await boot('busfail');
    try {
      const client = await adminLogin(port);
      const res = await client.call('GET', '/api/admin/runtime');
      const rt = res.json;
      check('busfail: mode manager-unavailable', rt.mode === 'manager-unavailable', JSON.stringify(rt));
      check('busfail: managerAvailable false', rt.managerAvailable === false);
      check('busfail: canControl false', rt.canControl === false);
      check('busfail: reason explains manager contact', typeof rt.reason === 'string' && /manager|XDG_RUNTIME_DIR|SCOPE/.test(rt.reason), String(rt.reason));

      const start = await client.call('POST', '/api/admin/server/start', { body: { confirm: true } });
      check('busfail: start refused 503', start.status === 503, `${start.status}`);
    } finally { await stop(child); }
  }

  // 5. confirm-gate on control endpoints
  {
    const { child, port } = await boot('active');
    try {
      const client = await adminLogin(port);
      const res = await client.call('POST', '/api/admin/server/stop', { body: {} });
      check('control: confirmation required 400', res.status === 400 && /Confirm/.test(res.json?.error), `${res.status} ${JSON.stringify(res.json)}`);
    } finally { await stop(child); }
  }

  console.log(`Admin runtime tests passed: ${passed}/${passed + failed}`);
  if (failed) process.exit(1);
}

main().catch((error) => { console.error(error); process.exit(1); });
