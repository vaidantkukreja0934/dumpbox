'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * End-to-end application integration acceptance (Phase m09650).
 *
 * Proves that the genuine SMB provisioner, project-quota host integration and
 * fanotify listener are reachable through registered application routes and
 * reflect real state — using isolated disposable backends and test-only host
 * runner stubs. Host operations are NEVER executed against the real host.
 *
 * Run: node scripts/test-app-integration.js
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

function request(port, method, p, { body, headers = {}, agent } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: HOST, port, method, path: p,
      headers: {
        ...(data && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
        ...(data ? { 'Content-Length': data.length } : {}),
        ...headers,
      },
      agent,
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
  async function call(method, p, { body, raw, agent } = {}) {
    const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    const res = await request(port, method, p, {
      body,
      agent,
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

async function boot(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-appint-'));
  const dataDir = path.join(dir, 'data');
  const storageDir = path.join(dir, 'storage');
  fs.mkdirSync(dataDir, { recursive: true });
  require('../backend/core/startup-storage-check').createFreshInstallMarker({ dataDir, storageDir });
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(path.join(storageDir, 'active', 'u1'), { recursive: true });
  fs.mkdirSync(path.join(storageDir, 'active', 'u2'), { recursive: true });
  const port = await freePort();
  // Fixture mounts file: pretend the active storage root is an ext4 mount with
  // project quotas enabled (test-only detection seam).
  const mountsFile = path.join(dir, 'mounts');
  fs.writeFileSync(mountsFile, `/dev/sim ${storageDir} ext4 rw,prjquota 0 0\n`);
  // The SMB run-user resolver requires real Unix accounts owning the per-user
  // storage subtrees. Fixture passwd maps both test users to the process
  // account (which owns everything under storageDir), and the subtrees are
  // pre-created so ownership validation passes.
  const passwdPath = path.join(dir, 'passwd');
  const me = os.userInfo();
  fs.writeFileSync(passwdPath,
    `admin:*:${me.uid}:${me.gid}::/srv/users/admin:/bin/bash\n` +
    `alice:*:${me.uid}:${me.gid}::/srv/users/alice:/bin/bash\n`, 'utf8');
  const env = {
    ...process.env,
    PORT: String(port),
    HOST,
    DUMPBOX_DATA_DIR: dataDir,
    DUMPBOX_STORAGE_DIR: storageDir,
    DUMPBOX_SESSION_SECRET: 'appint-session-secret-change-after-run',
    DUMPBOX_TRUST_PROXY: 'loopback',
    DUMPBOX_ALLOW_HOST_SMB: '1',
    DUMPBOX_TEST_SMB_RUNNER: path.join(ROOT, 'scripts/fixtures/smb-runner-stub.js'),
    DUMPBOX_TEST_PASSWD_PATH: passwdPath,
    DUMPBOX_TEST_SMB_CONF_PATH: path.join(dir, 'smb.conf.d/dumpbox.conf'),
    DUMPBOX_TEST_SMB_STAGING_CONF: path.join(dir, 'smb-staging.conf'),
    DUMPBOX_ALLOW_HOST_QUOTA: '1',
    DUMPBOX_TEST_HOST_RUNNER: path.join(ROOT, 'scripts/fixtures/quota-runner-stub.js'),
    DUMPBOX_TEST_MOUNTS_FILE: mountsFile,
    DUMPBOX_TEST_HELPER_PATH: path.join(ROOT, 'backend/helper/dumpbox-smb-helper'),
    DUMPBOX_TEST_HELPER_FORCE_OK: '1',
    DUMPBOX_TEST_HELPER_SPAWN: path.join(ROOT, 'scripts/fixtures/smb-helper-spawn-stub.js'),
    DUMPBOX_TEST_HELPER_LOG: path.join(dir, 'helper.log'),
    DUMPBOX_TEST_HELPER_METHODS: 'pkexec',
    DUMPBOX_TEST_HELPER_HOST_ACCOUNTS: 'existinghostuser',
    DUMPBOX_TEST_HELPER_STATE_FILE: path.join(dir, 'helper-accounts.state'),
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  try {
    await waitForHealth(port);
  } catch (error) {
    console.error(`backend stderr:\n${stderr}`);
    throw error;
  }
  return { child, port, dir, dataDir, storageDir, stderr: () => stderr, mountsFile };
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
    child.on('exit', () => { clearTimeout(t); resolve(); });
  });
}

function fixtureFanotifyHelper(dir) {
  const helper = path.join(dir, 'fanotify-helper-stub.sh');
  fs.writeFileSync(helper, `#!/usr/bin/env bash\nfor i in 1 2 3; do\n  echo '{"kind":"event","mask":["CREATE"],"pid":42}'\n  sleep 0.2\n  if [ "$(jobs -r | wc -l)" -gt 0 ]; then wait; fi\ndone\nsleep 30\n`);
  fs.chmodSync(helper, 0o755);
  return helper;
}

async function main() {
  // ---------------------------------------------------------------- A: SMB
  const smb = await boot();
  try {
    const client = makeClient(smb.port);

    // Setup first admin.
    let res = await client.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
    check('setup first admin', [200, 201].includes(res.status), `status ${res.status}`);

    res = await client.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });
    check('admin login', res.status === 200, `status ${res.status}`);

    res = await client.call('POST', '/api/admin/users', { body: { username: 'alice', password: 'Alice12345!', role: 'USER', quotaGb: 50 } });
    check('create user alice', res.status === 200, `status ${res.status} ${JSON.stringify(res.json)}`);

    // SMB app credential for alice (distinct host account, added via app route).
    res = await client.call('PUT', '/api/admin/smb/users', { body: { username: 'alice', password: 'SMBpw12345' } });
    check('add SMB credential for alice', res.status === 200, `status ${res.status} ${JSON.stringify(res.json)}`);

    res = await client.call('GET', '/api/admin/smb/status');
    check('smb status 200', res.status === 200, `status ${res.status}`);
    const hp = res.json && res.json.smb && res.json.smb.hostProvisioning;
    check('pendingUsers includes alice before provisioning', !!hp && Array.isArray(hp.pendingUsers) && hp.pendingUsers.includes('alice'), JSON.stringify(hp));
    check('hostAccounts includes unrelated existing host account', !!hp && hp.hostAccounts >= 1, JSON.stringify(hp));

    res = await client.call('POST', '/api/admin/smb/provision', { body: { passwords: { alice: 'HostPass123!' } } });
    check('provision alice via app route', res.status === 200 && res.json && res.json.ok === true, `status ${res.status} ${JSON.stringify(res.json)}`);
    check('provision created [alice]', Array.isArray(res.json && res.json.created) && res.json.created[0] === 'alice', JSON.stringify(res.json && res.json.created));

    res = await client.call('GET', '/api/admin/smb/status');
    const hp2 = res.json && res.json.smb && res.json.smb.hostProvisioning;
    check('configuredUsers includes alice after provisioning', !!hp2 && Array.isArray(hp2.configuredUsers) && hp2.configuredUsers.includes('alice'), JSON.stringify(hp2));
    check('pendingUsers empty after provisioning', !!hp2 && Array.isArray(hp2.pendingUsers) && hp2.pendingUsers.length === 0, JSON.stringify(hp2));

    // Idempotent re-provision.
    res = await client.call('POST', '/api/admin/smb/provision', { body: { passwords: { alice: 'HostPass123!' } } });
    check('re-provision idempotent (created [])', res.status === 200 && Array.isArray(res.json && res.json.created) && res.json.created.length === 0, JSON.stringify(res.json));

    // Audit recorded.
    res = await client.call('GET', '/api/admin/audit?limit=50');
    const hasAudit = Array.isArray(res.json && res.json.items) && res.json.items.some((e) => e.action === 'admin.smb.provision' && e.result === 'success');
    check('audit records admin.smb.provision success', hasAudit, `items=${res.json && res.json.items && res.json.items.length}`);

    // Failure propagation: invalid passwords shape.
    res = await client.call('POST', '/api/admin/smb/provision', { body: { passwords: 'nope' } });
    check('invalid passwords shape → 400', res.status === 400 && res.json && res.json.code === 'INVALID_PASSWORDS', `status ${res.status} ${JSON.stringify(res.json)}`);

    // Host ops gating: separate backend without allow flag.
    const gated = await boot({ DUMPBOX_ALLOW_HOST_SMB: '0' });
    try {
      const gclient = makeClient(gated.port);
      await gclient.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
      await gclient.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });
      await gclient.call('POST', '/api/admin/users', { body: { username: 'bob', password: 'Bob12345!', role: 'USER', quotaGb: 20 } });
      await gclient.call('PUT', '/api/admin/smb/users', { body: { username: 'bob', password: 'SMBpw12345' } });
      const g = await gclient.call('POST', '/api/admin/smb/provision', { body: { passwords: { bob: 'HostPass123!' } } });
      check('provision refused when host ops disabled → 409', g.status === 409 && g.json && g.json.code === 'HOST_SMB_DISABLED', `status ${g.status}`);
    } finally {
      await stop(gated.child);
      fs.rmSync(gated.dir, { recursive: true, force: true });
    }

    // Host-step failure propagation.
    const failMode = await boot({ DUMPBOX_TEST_SMB_RUNNER_MODE: 'add-fail' });
    try {
      const fclient = makeClient(failMode.port);
      await fclient.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
      await fclient.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });
      await fclient.call('POST', '/api/admin/users', { body: { username: 'carol', password: 'Carol12345!', role: 'USER', quotaGb: 20 } });
      await fclient.call('PUT', '/api/admin/smb/users', { body: { username: 'carol', password: 'SMBpw12345' } });
      const f = await fclient.call('POST', '/api/admin/smb/provision', { body: { passwords: { carol: 'HostPass123!' } } });
      check('host failure propagated → 409 HOST_SMB_FAILED', f.status === 409 && f.json && f.json.code === 'HOST_SMB_FAILED', `status ${f.status} ${JSON.stringify(f.json)}`);
    } finally {
      await stop(failMode.child);
      fs.rmSync(failMode.dir, { recursive: true, force: true });
    }
  } finally {
    await stop(smb.child);
    fs.rmSync(smb.dir, { recursive: true, force: true });
  }

  // -------------------------------------------------------------- B: Quota
  const quota = await boot();
  try {
    const client = makeClient(quota.port);
    await client.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
    await client.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });

    let res = await client.call('GET', '/api/admin/storage/capabilities');
    check('capabilities 200 with quotaHost verified', res.status === 200 && res.json && res.json.quotaHost && res.json.quotaHost.verified === true, JSON.stringify(res.json && res.json.quotaHost));
    check('quotaHost supported true via fixture mounts', res.json && res.json.quotaHost.supported === true, JSON.stringify(res.json && res.json.quotaHost));

    res = await client.call('POST', '/api/admin/users', { body: { username: 'bob', password: 'Bob12345!', role: 'USER', quotaGb: 50 } });
    const bobId = res.json && res.json.user && res.json.user.id;
    check('create bob', res.status === 200 && Number.isInteger(bobId), `status ${res.status}`);

    res = await client.call('PATCH', `/api/admin/users/${bobId}`, { body: { quotaGb: 120 } });
    check('quota change reaches user route', res.status === 200 && res.json && res.json.user && res.json.user.quotaBytes === 120 * 1024 * 1024 * 1024, `status ${res.status} ${JSON.stringify(res.json)}`);

    res = await client.call('PUT', `/api/admin/storage/project-ids/${bobId}`);
    check('project id allocated with host inheritance (stub ok)', res.status === 200 && Number.isInteger(res.json && res.json.projectId), `status ${res.status} ${JSON.stringify(res.json)}`);

    // Failure: chattr fails.
    const chattrFail = await boot({ DUMPBOX_TEST_HOST_RUNNER_MODE: 'chattr-fail' });
    try {
      const c = makeClient(chattrFail.port);
      await c.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
      await c.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });
      const cr = await c.call('POST', '/api/admin/users', { body: { username: 'dave', password: 'Dave12345!', role: 'USER', quotaGb: 10 } });
      const daveId = cr.json && cr.json.user && cr.json.user.id;
      const ir = await c.call('PUT', `/api/admin/storage/project-ids/${daveId}`);
      check('inheritance failure → 409 INHERITANCE_FAILED', ir.status === 409 && ir.json && ir.json.code === 'INHERITANCE_FAILED', `status ${ir.status} ${JSON.stringify(ir.json)}`);
    } finally {
      await stop(chattrFail.child);
      fs.rmSync(chattrFail.dir, { recursive: true, force: true });
    }
  } finally {
    await stop(quota.child);
    fs.rmSync(quota.dir, { recursive: true, force: true });
  }

  // ---------------------------------------------------------- C: fanotify
  const fan = await boot();
  try {
    const client = makeClient(fan.port);
    await client.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
    await client.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });
    let res = await client.call('GET', '/api/admin/fanotify/health');
    check('fanotify health reflects disabled helper', res.status === 200 && res.json && res.json.fanotify && res.json.fanotify.mode === 'disabled', JSON.stringify(res.json));
  } finally {
    await stop(fan.child);
    fs.rmSync(fan.dir, { recursive: true, force: true });
  }

  const fanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-fanhelper-'));
  const helper = fixtureFanotifyHelper(fanDir);
  const fanOn = await boot({ DUMPBOX_FANOTIFY_ENABLED: '1', DUMPBOX_FANOTIFY_HELPER: helper });
  try {
    const client = makeClient(fanOn.port);
    await client.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
    await client.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });

    // Poll until the listener has started and processed helper events.
    let health = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const res = await client.call('GET', '/api/admin/fanotify/health');
      health = res.json && res.json.fanotify;
      if (health && health.mode !== 'disabled' && health.events > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    check('fanotify health reports kernel mode with events', !!health && health.mode === 'kernel' && health.events >= 1, JSON.stringify(health));
    check('fanotify health running true', !!health && health.running === true, JSON.stringify(health));
  } finally {
    await stop(fanOn.child);
    fs.rmSync(fanOn.dir, { recursive: true, force: true });
    fs.rmSync(fanDir, { recursive: true, force: true });
  }

  // ------------------------------------------------------------- D: Backup
  // Backup create→verify through app routes (deep restore semantics covered by
  // scripts/test-backup-verify.js on disposable targets; this proves the app
  // route itself streams a valid verifiable archive).
  const bak = await boot();
  try {
    const client = makeClient(bak.port);
    await client.call('POST', '/api/setup', { body: { username: 'admin', password: 'Admin123!' } });
    await client.call('POST', '/api/login', { body: { username: 'admin', password: 'Admin123!' } });

    const res = await client.call('GET', '/api/admin/backup', { agent: new http.Agent({ keepAlive: false }) });
    check('backup route 200 and zip magic', res.status === 200 && res.body.length > 4 && res.body[0] === 0x50 && res.body[1] === 0x4b, `status ${res.status} bytes ${res.body.length}`);
    const hasManifest = res.body.toString('latin1').includes('manifest.json');
    check('backup archive contains manifest.json', hasManifest);
  } finally {
    await stop(bak.child);
    fs.rmSync(bak.dir, { recursive: true, force: true });
  }

  // --------------------------------------------------------------- Summary
  console.log(`\nApp integration acceptance: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
