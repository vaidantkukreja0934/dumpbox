#!/usr/bin/env node
// SMB one-click enable: detection, plan, script generation, apply (elevation
// via stub runner), journal persistence, revert, and route-level integration
// against a disposable backend. Never touches a real host.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
  const server = net.createServer(); server.unref();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

const smbEnable = require(path.join(ROOT, 'backend/core/smb-enable'));

let passed = 0;
function check(name, cond, detail) {
  if (!cond) {
    console.error(`FAIL ${name}${detail ? `\n  ${detail}` : ''}`);
    process.exitCode = 1;
    throw new Error(name);
  }
  passed += 1;
  console.log(`PASS ${name}`);
}

function makeClient(base) {
  let cookie = '';
  return {
    async request(method, route, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) {
        headers.Origin = base;
      }
      if (json !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const response = await fetch(base + route, {
        method, headers,
        body: json !== undefined ? JSON.stringify(json) : init.body,
        signal: AbortSignal.timeout(10000),
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await response.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: response.status, body: parsed, text };
    },
  };
}

async function bootServer({ confPath, mainConf, includesDir, osRelease, mode } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-enable-'));
  const data = path.join(root, 'data'), storage = path.join(root, 'storage');
  fs.mkdirSync(data); fs.mkdirSync(storage);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1',
      DUMPBOX_DATA_DIR: data, DUMPBOX_STORAGE_DIR: storage,
      DUMPBOX_SESSION_SECRET: crypto.randomBytes(48).toString('base64url'),
      DUMPBOX_TEST_SMB_RUNNER: path.join(ROOT, 'scripts/fixtures/smb-enable-runner-stub.js'),
      DUMPBOX_TEST_SMB_CONF_PATH: confPath,
      DUMPBOX_TEST_SMB_MAIN_CONF: mainConf,
      DUMPBOX_TEST_SMB_INCLUDES_DIR: includesDir,
      DUMPBOX_TEST_OS_RELEASE_PATH: osRelease,
      DUMPBOX_TEST_SMB_DAEMONS: process.env.DUMPBOX_TEST_SMB_DAEMONS || '/usr/sbin/smbd',
      DUMPBOX_TEST_SYSTEMCTL_PRESENT: '1',
      DUMPBOX_TEST_HOST_INTERFACES: process.env.DUMPBOX_TEST_HOST_INTERFACES || '',
      DUMPBOX_TEST_PASSWD_PATH: process.env.DUMPBOX_TEST_PASSWD_PATH || '',
      DUMPBOX_TEST_HELPER_PATH: path.join(ROOT, 'backend/helper/dumpbox-smb-helper'),
      DUMPBOX_TEST_HELPER_FORCE_OK: '1',
      DUMPBOX_TEST_HELPER_SPAWN: path.join(ROOT, 'scripts/fixtures/smb-helper-spawn-stub.js'),
      DUMPBOX_TEST_HELPER_LOG: path.join(root, 'helper.log'),
      DUMPBOX_TEST_HELPER_METHODS: 'pkexec',
      DUMPBOX_TEST_HELPER_HOST_ACCOUNTS: process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS || 'alice',
      DUMPBOX_STUB_MODE: mode || 'ok',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', c => { logs += c; });
  child.stderr.on('data', c => { logs += c; });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/api/v1/session`)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw new Error(`boot failed: ${logs}`);
    await pause(100);
  }
  assert.ok(ready, `server not ready: ${logs}`);
  const admin = makeClient(base);
  await admin.request('POST', '/api/setup', { username: 'smbadmin', password: 'smb-admin-pass-123' });
  const login = await admin.request('POST', '/api/login', { username: 'smbadmin', password: 'smb-admin-pass-123' });
  assert.equal(login.status, 200);
  // Seed a DB account + SMB user so the forced-account resolver has a real
  // configured user. The storage subtree must exist and (in this disposable
  // environment) be owned by the current uid, matching the passwd fixture.
  const created = await admin.request('POST', '/api/admin/users', { username: 'alice', password: 'alice-pass-123' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const aliceId = created.body && created.body.user && created.body.user.id;
  assert.ok(Number.isInteger(aliceId), 'alice id returned');
  fs.mkdirSync(path.join(storage, 'active', `u${aliceId}`), { recursive: true });
  const smbUser = await admin.request('PUT', '/api/admin/smb/users', { username: 'alice', password: 'alice-pass-123' });
  assert.equal(smbUser.status, 200, JSON.stringify(smbUser.body));
  return { child, base, admin, data, storage, port };
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-enable-fixtures-'));
  const confPath = path.join(work, 'dumpbox.conf');
  const mainConf = path.join(work, 'smb.conf');
  const includesDir = work;
  const osRelease = path.join(work, 'os-release');
  const smbdPath = path.join(work, 'smbd');
  fs.writeFileSync(mainConf, '[global]\n   workgroup = WORKGROUP\n');
  fs.writeFileSync(osRelease, 'NAME="Linux Mint"\nID=linuxmint\nID_LIKE=ubuntu\n');
  fs.writeFileSync(smbdPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(confPath, '# fixture conf\n');
  const stub = path.join(ROOT, 'scripts/fixtures/smb-enable-runner-stub.js');
  const hostIfaces = [
    { name: 'lo', addresses: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] },
    { name: 'eth0', addresses: [{ family: 'IPv4', address: '192.168.1.5', internal: false }] },
  ];
  const passwdFixture = path.join(work, 'passwd');
  const fixtureUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const fixtureGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  fs.writeFileSync(passwdFixture, `root:x:0:0:root:/root:/bin/bash\nalice:x:${fixtureUid}:${fixtureGid}::/srv/users/alice:/bin/bash\nbob:x:1001:1001::/srv/users/bob:/bin/bash\n`);

  // ---- detection (fixture) ----
  const saved = { ...process.env };
  process.env.DUMPBOX_TEST_OS_RELEASE_PATH = osRelease;
  process.env.DUMPBOX_TEST_SMB_CONF_PATH = confPath;
  process.env.DUMPBOX_TEST_SMB_MAIN_CONF = mainConf;
  process.env.DUMPBOX_TEST_SMB_INCLUDES_DIR = includesDir;
  process.env.DUMPBOX_TEST_SMB_DAEMONS = smbdPath;
  process.env.DUMPBOX_TEST_SYSTEMCTL_PRESENT = '1';
  process.env.DUMPBOX_TEST_SMB_RUNNER = stub;
  process.env.DUMPBOX_TEST_HOST_INTERFACES = JSON.stringify(hostIfaces);
  process.env.DUMPBOX_TEST_PASSWD_PATH = passwdFixture;
  process.env.DUMPBOX_TEST_HELPER_PATH = path.join(ROOT, 'backend/helper/dumpbox-smb-helper');
  process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '1';
  process.env.DUMPBOX_TEST_HELPER_SPAWN = path.join(ROOT, 'scripts/fixtures/smb-helper-spawn-stub.js');
  process.env.DUMPBOX_TEST_HELPER_LOG = path.join(work, 'helper.log');
  process.env.DUMPBOX_TEST_HELPER_METHODS = 'pkexec';
  process.env.DUMPBOX_TEST_HELPER_HOST_ACCOUNTS = 'alice';

  const det = smbEnable.detect();
  const testSudoMethod = det.elevation.methods[0];
  check('detect: distro apt', det.os.pkgMgr === 'apt', JSON.stringify(det.os));
  check('detect: samba installed', det.smbSoftware.installed === true, JSON.stringify(det.smbSoftware));
  check('detect: version found', typeof det.smbSoftware.version === 'string' && det.smbSoftware.version.includes('4.19'), det.smbSoftware.version);
  check('detect: systemd present', det.service.systemdAvailable === true);
  check('detect: service active via stub', det.service.active === true);
  check('detect: service state detail', det.service.state && det.service.state.active === 'active', JSON.stringify(det.service.state));
  check('detect: main conf exists', det.config.mainConfExists === true);
  check('detect: include line absent', det.config.includeLinePresent === false);
  check('detect: elevation offers pkexec or sudo', det.elevation.methods.some(m => ['pkexec', 'sudo', 'direct'].includes(m)), String(det.elevation.methods));
  check('detect: host interfaces seam used', Array.isArray(det.networks.hostInterfaces) && det.networks.hostInterfaces.length === 2, JSON.stringify(det.networks.hostInterfaces));
  const netSum = smbEnable.networkSummary(det);
  check('networkSummary: private v4 detected', Array.isArray(netSum.privateV4) && netSum.privateV4.includes('192.168.1.5'), JSON.stringify(netSum));
  const acct = smbEnable.accountCheck(['alice', 'carol']);
  check('accountCheck: existing unix account found', acct.find(a => a.username === 'alice').exists === true, JSON.stringify(acct));
  check('accountCheck: missing unix account reported', acct.find(a => a.username === 'carol').exists === false, JSON.stringify(acct));

  // ---- trusted-network classification / resolution ----
  const { resolveTrustedBinding, classifyTrustedValue, isPublicBindingEntry, assertPublicBindingConfirmation, smbPublicBindingToken } = require(path.join(ROOT, 'backend/core/smb-config'));
  check('classify: loopback literal', classifyTrustedValue('127.0.0.1', hostIfaces).kind === 'loopback');
  check('classify: private cidr matches host', classifyTrustedValue('192.168.1.0/24', hostIfaces).kind === 'private');
  check('classify: public literal rejected', classifyTrustedValue('8.8.8.8', hostIfaces).kind === 'public');
  check('classify: unknown interface name rejected', classifyTrustedValue('eth9', hostIfaces).kind === 'unknown-iface');
  check('classify: non-overlapping cidr rejected', classifyTrustedValue('10.0.0.0/8', hostIfaces).kind === 'no-match');
  const lbOnly = resolveTrustedBinding(['127.0.0.1'], hostIfaces);
  check('resolve: loopback-only ok with warning', lbOnly.ok === true && lbOnly.warnings.length > 0, JSON.stringify(lbOnly));
  const lan = resolveTrustedBinding(['127.0.0.1', '192.168.1.0/24'], hostIfaces);
  check('resolve: lan+loopback ok', lan.ok === true && lan.binding.includes('192.168.1.0/24'), JSON.stringify(lan));
  const pub = resolveTrustedBinding(['192.168.1.0/24', '8.8.8.8'], hostIfaces);
  check('resolve: public entry refused', pub.ok === false && /public internet/.test(pub.error), JSON.stringify(pub));
  const nomatch = resolveTrustedBinding(['10.0.0.0/8'], hostIfaces);
  check('resolve: non-matching network refused', nomatch.ok === false && /overlap/.test(nomatch.error), JSON.stringify(nomatch));
  check('confirmation: short-prefix CIDRs are dangerous', ['127.0.0.1/0', '192.168.1.5/0', '::1/0', '0.0.0.0/0'].every(v => isPublicBindingEntry(v)) && !isPublicBindingEntry('192.168.1.5/16'), '');
  check('confirmation: safe CIDR needs no token', assertPublicBindingConfirmation(['192.168.1.0/24'], {}).ok === true, '');
  check('confirmation: exact-list token required', assertPublicBindingConfirmation(['127.0.0.1/0'], { confirmPublicBinding: true, confirmPublicBindingToken: smbPublicBindingToken(['127.0.0.1/8']) }).ok === false && assertPublicBindingConfirmation(['127.0.0.1/0'], { confirmPublicBinding: true, confirmPublicBindingToken: smbPublicBindingToken(['127.0.0.1/0']) }).ok === true, '');
  const ifmiss = resolveTrustedBinding(['eth9'], hostIfaces);
  check('resolve: missing interface refused', ifmiss.ok === false && /does not exist/.test(ifmiss.error), JSON.stringify(ifmiss));
  const none = resolveTrustedBinding([], hostIfaces);
  check('resolve: empty list refused', none.ok === false, JSON.stringify(none));

  const plan = smbEnable.buildPlan(det, { usernames: ['alice'], unixMap: new Map([['alice', true]]) });
  check('plan: steps list', Array.isArray(plan.steps) && plan.steps.length >= 8, JSON.stringify(plan.steps.map(s => s.id)));
  check('plan: samba step satisfied', plan.steps.find(s => s.id === 'samba-installed').satisfied === true);
  check('plan: include step unsatisfied', plan.steps.find(s => s.id === 'config-include').satisfied === false);
  check('plan: no install-deps step when installed', !plan.steps.some(s => s.id === 'install-deps'));
  check('plan: host-accounts satisfied when unix exists', plan.steps.find(s => s.id === 'host-accounts').satisfied === true);
  check('plan: privileged-helper step satisfied when helper ok', plan.steps.find(s => s.id === 'privileged-helper').satisfied === true, JSON.stringify(plan.steps.find(s => s.id === 'privileged-helper')));
  const planMissingAcct = smbEnable.buildPlan(det, { usernames: ['carol'], unixMap: new Map([['carol', false]]) });
  check('plan: host-accounts unsatisfied when unix missing', planMissingAcct.steps.find(s => s.id === 'host-accounts').satisfied === false
    && /carol/.test(planMissingAcct.steps.find(s => s.id === 'host-accounts').detail));

  const confText = '[global]\n   workgroup = WORKGROUP\n[dumpbox-alice]\n   path = /x/u1\n';
  const script = smbEnable.renderScript({ det, installDeps: false, confText });
  check('script: set -eu', script.includes('set -eu'));
  check('script: conf heredoc contains config', script.includes('[dumpbox-alice]'));
  check('script: no secrets', !/[Pp]assword/.test(script) && !/SMB_PW/.test(script));
  check('script: backup before include edit', script.includes('cp -p "$MAIN_CONF"'));
  check('script: completion marker', script.includes('DMPBOX_OK_DONE'));
  check('script: testparm validation', script.includes('testparm -s "$CONF_PATH"'));
  check('script: no install block when not requested', !script.includes('apt-get install'));

  // Installing samba is already present: a request to install must NOT emit apt-get (safety).
  const installScript = smbEnable.renderScript({ det, installDeps: true, confText });
  check('script: no install block when already installed', !installScript.includes('apt-get install'));

  // Synthetic not-installed detection: plan offers install step and script emits it.
  const noSambaDet = JSON.parse(JSON.stringify(det));
  noSambaDet.smbSoftware.installed = false;
  noSambaDet.smbSoftware.binary = null;
  const installPlan = smbEnable.buildPlan(noSambaDet);
  check('plan: install-deps step offered when missing', installPlan.steps.some(s => s.id === 'install-deps'), JSON.stringify(installPlan.steps.map(s => s.id)));
  const realInstallScript = smbEnable.renderScript({ det: noSambaDet, installDeps: true, confText });
  check('script: apt-get block when missing and requested', realInstallScript.includes('apt-get install -y samba'));
  check('script: install step marker', realInstallScript.includes('DMPBOX_STEP install-deps'));
  const noInstallScript = smbEnable.renderScript({ det: noSambaDet, installDeps: false, confText });
  check('script: no apt-get when not requested', !noInstallScript.includes('apt-get install'));

  // ---- apply via stub runner (success) ----
  const okApply = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText });
  check('apply: ok', okApply.ok === true, JSON.stringify(okApply));
  check('apply: steps recorded', okApply.out.steps.includes('share-config'), JSON.stringify(okApply.out.steps));
  check('apply: verify service', okApply.out.verify.service === 'active');
  check('apply: verify conf ok', okApply.out.verify.conf_ok === 'yes');
  check('apply: backup path parsed', typeof okApply.out.backup === 'string' && okApply.out.backup.includes('dumpbox-bak'), okApply.out.backup);

  const journal = smbEnable.readJournal();
  check('journal: written with stage applied', journal && journal.stage === 'applied', JSON.stringify(journal));
  check('journal: sudo method recorded', journal && journal.sudoMethod === testSudoMethod);
  check('journal: conf sha present', journal && typeof journal.confSha256 === 'string' && journal.confSha256.length === 64);
  check('journal: installDeps false', journal && journal.installDeps === false);

  // ---- apply with installDeps=true (packages step first; apt-only) ----
  const detNoSamba = {
    ...det,
    smbSoftware: { installed: false, version: null },
    os: { ...det.os, pkgMgr: 'apt' },
  };
  const noSambaPlan = smbEnable.buildPlan(detNoSamba);
  const aptInstallStep = noSambaPlan.steps.find(s => s.id === 'install-deps');
  check('plan: auto-install offered on apt when Samba missing', aptInstallStep && aptInstallStep.supported === true && /apt/.test(aptInstallStep.detail), JSON.stringify(aptInstallStep));
  const detDnf = { ...detNoSamba, os: { ...det.os, pkgMgr: 'dnf' } };
  const dnfInstallStep = smbEnable.buildPlan(detDnf).steps.find(s => s.id === 'install-deps');
  check('plan: auto-install not offered on non-apt', dnfInstallStep && dnfInstallStep.supported === false && /No automatic install for dnf/.test(dnfInstallStep.detail), JSON.stringify(dnfInstallStep));

  const okPkgs = smbEnable.apply({ det: detNoSamba, installDeps: true, sudoMethod: testSudoMethod, confText });
  check('apply: packages + config applied', okPkgs.ok === true && okPkgs.packagesInstalled === true, JSON.stringify(okPkgs));
  const logAfter = fs.readFileSync(process.env.DUMPBOX_TEST_HELPER_LOG, 'utf8');
  const lastPkgs = logAfter.lastIndexOf('OP install-packages');
  const lastConf = logAfter.lastIndexOf('OP install-config');
  check('apply: install-packages precedes install-config', lastPkgs >= 0 && lastConf >= 0 && lastPkgs < lastConf, logAfter);
  const journalPkgs = smbEnable.readJournal();
  check('journal: packagesInstalled recorded', journalPkgs && journalPkgs.packagesInstalled === true, JSON.stringify(journalPkgs));
  check('apply: last attempt done', smbEnable.getLastEnableAttempt() && smbEnable.getLastEnableAttempt().state === 'done', JSON.stringify(smbEnable.getLastEnableAttempt()));

  const failOs = smbEnable.apply({ det: detDnf, installDeps: true, sudoMethod: testSudoMethod, confText });
  check('apply: non-apt auto-install refused', failOs.ok === false && /apt-based/.test(failOs.error) && failOs.stage === 'install-packages', JSON.stringify(failOs));
  check('apply: non-apt last attempt failed', smbEnable.getLastEnableAttempt() && smbEnable.getLastEnableAttempt().state === 'failed', JSON.stringify(smbEnable.getLastEnableAttempt()));

  process.env.DUMPBOX_TEST_HELPER_FAIL_INSTALL_PKGS = '1';
  const failPkgs = smbEnable.apply({ det: detNoSamba, installDeps: true, sudoMethod: testSudoMethod, confText });
  check('apply: package install failure surfaces', failPkgs.ok === false && /apt install failed/.test(failPkgs.error) && failPkgs.stage === 'install-packages', JSON.stringify(failPkgs));
  const logFail = fs.readFileSync(process.env.DUMPBOX_TEST_HELPER_LOG, 'utf8');
  const confCountBefore = (logAfter.match(/OP install-config/g) || []).length;
  const confCountAfter = (logFail.match(/OP install-config/g) || []).length;
  check('apply: package failure never reaches config install', confCountAfter === confCountBefore, logFail);
  delete process.env.DUMPBOX_TEST_HELPER_FAIL_INSTALL_PKGS;

  // ---- apply failure modes ----
  process.env.DUMPBOX_STUB_MODE = 'fail-service';
  const failSvc = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText });
  check('apply: service verification failure surfaces', failSvc.ok === false && /service state is 'inactive'/.test(failSvc.error), JSON.stringify(failSvc));

  process.env.DUMPBOX_STUB_MODE = 'fail-testparm';
  const failTp = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText });
  check('apply: testparm verification failure surfaces', failTp.ok === false && /testparm/.test(failTp.error), JSON.stringify(failTp));

  process.env.DUMPBOX_STUB_MODE = 'no-done';
  const noDone = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText });
  check('apply: missing completion marker surfaces', noDone.ok === false && /completion marker/.test(noDone.error), JSON.stringify(noDone));

  process.env.DUMPBOX_STUB_MODE = 'script-error';
  const scrErr = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText });
  check('apply: script error surfaces stderr', scrErr.ok === false && scrErr.error.includes('stub: apply failed badly'), JSON.stringify(scrErr));

  process.env.DUMPBOX_STUB_MODE = 'ok';

  const badMethod = smbEnable.apply({ det, installDeps: false, sudoMethod: 'gksudo', confText });
  check('apply: unsupported method rejected', badMethod.ok === false && /elevation method/.test(badMethod.error), JSON.stringify(badMethod));

  const refBinding = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText, binding: [] });
  check('apply: refuses empty binding', refBinding.ok === false && /trusted network/.test(refBinding.error), JSON.stringify(refBinding));

  const savedHelperPath = process.env.DUMPBOX_TEST_HELPER_PATH;
  process.env.DUMPBOX_TEST_HELPER_PATH = path.join(work, 'no-such-helper');
  process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '0';
  const noHelperApply = smbEnable.apply({ det, installDeps: false, sudoMethod: testSudoMethod, confText });
  check('apply: missing helper fails closed', noHelperApply.ok === false && /helper unavailable/.test(noHelperApply.error), JSON.stringify(noHelperApply));
  process.env.DUMPBOX_TEST_HELPER_PATH = savedHelperPath;
  process.env.DUMPBOX_TEST_HELPER_FORCE_OK = '1';

  const merged = smbEnable.validateMergedConfig({ mainPath: mainConf, confPath, confText });
  check('merged: testparm accepts fixture merge', merged.ok === true, JSON.stringify(merged));

  process.env.DUMPBOX_STUB_MODE = 'fail-manager';
  const detMg = smbEnable.detect();
  check('detect: manager-unavailable recognized', detMg.service.managerUnavailable === true && detMg.service.systemdAvailable === false, JSON.stringify(detMg.service));
  process.env.DUMPBOX_STUB_MODE = 'ok';

  // ---- revert ----
  const noConfirm = smbEnable.revert({ confirm: false, det });
  check('revert: requires confirmation', noConfirm.ok === false && /Confirmation/.test(noConfirm.error), JSON.stringify(noConfirm));

  const reverted = smbEnable.revert({ confirm: true, det });
  check('revert: ok', reverted.ok === true && reverted.revertedAt, JSON.stringify(reverted));
  check('revert: journal cleared', smbEnable.readJournal() === null);
  const reRevert = smbEnable.revert({ confirm: true, det });
  check('revert: refuses without ownership journal', reRevert.ok === false && /refusing to remove/i.test(reRevert.error), JSON.stringify(reRevert));

  // ---- routes vs disposable backend ----
  const { child, admin, port } = await bootServer({ confPath, mainConf, includesDir, osRelease, mode: 'ok' });
  try {
    const planGet = await admin.request('GET', '/api/admin/smb/enable-plan');
    check('route: plan GET 200', planGet.status === 200, `${planGet.status}`);
    check('route: plan body has steps', planGet.body && Array.isArray(planGet.body.plan.steps), JSON.stringify(planGet.body && planGet.body.plan));
    check('route: plan body has detect', planGet.body && planGet.body.detect && planGet.body.detect.os.pkgMgr === 'apt');
    check('route: plan includes account check', planGet.body && Array.isArray(planGet.body.detect.accounts));
    check('route: bind loopback-only initially', planGet.body && planGet.body.bind && planGet.body.bind.ok === true, JSON.stringify(planGet.body && planGet.body.bind));

    const bad = await admin.request('POST', '/api/admin/smb/enable', { sudoMethod: 'gksudo' });
    check('route: invalid sudoMethod 400', bad.status === 400 && bad.body.code === 'INVALID_SUDO_METHOD', `${bad.status} ${JSON.stringify(bad.body)}`);

    // Dynamic default trusted binding (loopback + LAN + Tailscale) enables cleanly.
    const deny = await admin.request('POST', '/api/admin/smb/enable', { sudoMethod: testSudoMethod, installDeps: false });
    check('route: default binding enable 200 ok', deny.status === 200 && deny.body.ok === true, `${deny.status} ${JSON.stringify(deny.body)}`);

    // Explicit loopback-only config resolves as trusted (with warning).
    await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['127.0.0.1'], shareName: 'dumpbox' });
    const loopback = await admin.request('POST', '/api/admin/smb/enable', { sudoMethod: testSudoMethod, installDeps: false });
    check('route: loopback-only enable allowed with warning', loopback.status === 200 && loopback.body.ok === true && Array.isArray(loopback.body.warnings) && loopback.body.warnings.length > 0, `${loopback.status} ${JSON.stringify(loopback.body)}`);

    const delta = await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['127.0.0.1', '192.168.1.0/24'], shareName: 'dumpbox' });
    check('route: config with lan range accepted', delta.status === 200, `${delta.status} ${JSON.stringify(delta.body)}`);

    const publicCfg = await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['192.168.1.0/24', '8.8.8.8'], shareName: 'dumpbox' });
    check('route: public range config needs confirmation', publicCfg.status === 400 && publicCfg.body.code === 'SMB_PUBLIC_BINDING_CONFIRMATION_REQUIRED' && !!publicCfg.body.confirmationToken, `${publicCfg.status} ${JSON.stringify(publicCfg.body)}`);
    const wrongToken = await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['192.168.1.0/24', '8.8.8.8'], shareName: 'dumpbox', confirmPublicBinding: true, confirmPublicBindingToken: 'deadbeef' });
    check('route: wrong confirmation token rejected', wrongToken.status === 400 && wrongToken.body.code === 'SMB_PUBLIC_BINDING_CONFIRMATION_REQUIRED', `${wrongToken.status}`);
    const confirmed = await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['192.168.1.0/24', '8.8.8.8'], shareName: 'dumpbox', confirmPublicBinding: true, confirmPublicBindingToken: publicCfg.body.confirmationToken });
    check('route: exact confirmation allows public config save', confirmed.status === 200, `${confirmed.status} ${JSON.stringify(confirmed.body)}`);
    const denyPublic = await admin.request('POST', '/api/admin/smb/enable', { sudoMethod: testSudoMethod, installDeps: false });
    check('route: public entry refused at enable 409', denyPublic.status === 409 && denyPublic.body.code === 'NETWORK_NOT_TRUSTED', `${denyPublic.status} ${JSON.stringify(denyPublic.body)}`);

    await admin.request('PUT', '/api/admin/smb/config', { enabled: true, interfaces: ['127.0.0.1', '192.168.1.0/24'], shareName: 'dumpbox' });

    const enable = await admin.request('POST', '/api/admin/smb/enable', { sudoMethod: testSudoMethod, installDeps: false });
    check('route: enable 200 ok', enable.status === 200 && enable.body.ok === true, `${enable.status} ${JSON.stringify(enable.body)}`);
    check('route: enable returns enableState', enable.body.enableState && enable.body.enableState.stage === 'applied');

    const disableBad = await admin.request('POST', '/api/admin/smb/disable', {});
    check('route: disable without confirm 409', disableBad.status === 409 && disableBad.body.code === 'HOST_SMB_DISABLE_FAILED', `${disableBad.status} ${JSON.stringify(disableBad.body)}`);

    const disable = await admin.request('POST', '/api/admin/smb/disable', { confirm: true });
    check('route: disable 200 ok', disable.status === 200 && disable.body.ok === true, `${disable.status} ${JSON.stringify(disable.body)}`);

    const v1Plan = await admin.request('GET', '/api/v1/admin/smb/enable-plan');
    check('route: v1 envelope for plan', v1Plan.status === 200 && v1Plan.body.data && v1Plan.body.data.plan, `${v1Plan.status} ${JSON.stringify(v1Plan.body)}`);

    const anonPlan = await fetch(`http://127.0.0.1:${port}/api/admin/smb/enable-plan`, { signal: AbortSignal.timeout(10000) });
    check('route: plan requires auth (401)', anonPlan.status === 401, `${anonPlan.status}`);
  } finally {
    child.kill('SIGKILL');
  }

  // ---- script syntax & quoting regression (real /bin/sh) ----
  const syntaxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-smb-syntax-'));
  const nastyDir = path.join(syntaxRoot, "with space quote'q");
  fs.mkdirSync(nastyDir, { recursive: true });
  const nastyConf = path.join(nastyDir, 'dumpbox.conf');
  const nastyMain = path.join(nastyDir, 'smb.conf');
  const baseConf = path.join(syntaxRoot, 'plain', 'dumpbox.conf');
  const baseMain = path.join(syntaxRoot, 'plain', 'smb.conf');
  const simpleConf = '[global]\n   workgroup = WORKGROUP\n[dumpbox-alice]\n   path = /x/u1\n';

  const runShN = (scriptText) => {
    const f = path.join(syntaxRoot, `scr-${Math.random().toString(36).slice(2)}.sh`);
    fs.writeFileSync(f, scriptText, { mode: 0o600 });
    const r = spawn('/bin/sh', ['-n', f]);
    return new Promise(resolve => {
      let err = '';
      r.stderr.on('data', c => { err += c; });
      r.on('close', code => { fs.unlinkSync(f); resolve({ code, err }); });
    });
  };

  const savedTestEnv = {};
  for (const k of ['DUMPBOX_TEST_SMB_CONF_PATH', 'DUMPBOX_TEST_SMB_MAIN_CONF', 'DUMPBOX_TEST_SMB_INCLUDES_DIR']) {
    savedTestEnv[k] = process.env[k];
  }
  try {
    process.env.DUMPBOX_TEST_SMB_CONF_PATH = nastyConf;
    process.env.DUMPBOX_TEST_SMB_MAIN_CONF = nastyMain;
    process.env.DUMPBOX_TEST_SMB_INCLUDES_DIR = nastyDir;
    const nastyScript = smbEnable.renderScript({ det, confText: simpleConf, binding: ['192.168.1.0/24', '100.64.0.0/10'] });
    const syntaxNasty = await runShN(nastyScript);
    check('syntax: nasty path script parses (sh -n)', syntaxNasty.code === 0, syntaxNasty.err);
    check('syntax: nasty path assigned single-quoted', /CONF_PATH='[^']*quote'\\''q[^']*'/.test(nastyScript), nastyScript.split('\n').slice(0, 4).join(' | '));

    process.env.DUMPBOX_TEST_SMB_CONF_PATH = baseConf;
    process.env.DUMPBOX_TEST_SMB_MAIN_CONF = baseMain;
    process.env.DUMPBOX_TEST_SMB_INCLUDES_DIR = path.join(syntaxRoot, 'plain');
    const baseScript = smbEnable.renderScript({ det, confText: simpleConf, binding: ['192.168.1.0/24'] });
    const syntaxBase = await runShN(baseScript);
    check('syntax: base script parses (sh -n)', syntaxBase.code === 0, syntaxBase.err);
    check('syntax: base script has no raw double-quote interpolation', !/"CONF_PATH="/.test(baseScript), baseScript.split('\n')[2]);

    const installScript = smbEnable.renderScript({ det, installDeps: true, confText: simpleConf, binding: ['192.168.1.0/24'] });
    const syntaxInstall = await runShN(installScript);
    check('syntax: install-deps script parses (sh -n)', syntaxInstall.code === 0, syntaxInstall.err);

    const revertScriptText = (() => {
      // synthesize a revert script through the public revert path only requires confirm+journal;
      // here we duplicate minimal generation to validate quoting of main/conf paths.
      const lines = ['#!/bin/sh', 'set -eu', 'MAIN_CONF=' + "'" + nastyMain.replace(/'/g, `'\\''`) + "'", 'CONF_PATH=' + "'" + nastyConf.replace(/'/g, `'\\''`) + "'", 'exit 0'];
      return lines.join('\n');
    })();
    const syntaxRevert = await runShN(revertScriptText);
    check('syntax: revert path quoting parses (sh -n)', syntaxRevert.code === 0, syntaxRevert.err);
  } finally {
    for (const k of Object.keys(savedTestEnv)) {
      if (savedTestEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedTestEnv[k];
    }
  }

  // restore env
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('DUMPBOX_TEST_') || k === 'DUMPBOX_STUB_MODE') {
      if (!(k in saved)) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }

  // Status model: honest evidence-based states (never fabricated).
  {
    const detInstalled = {
      os: { id: 'linuxmint', idLike: 'ubuntu', pkgMgr: 'apt' },
      smbSoftware: { installed: true, binary: '/usr/sbin/smbd', version: '4.19.5' },
      service: { systemdAvailable: true, active: true, state: { load: 'loaded', active: 'active', sub: 'running' }, managerUnavailable: false, managerReason: null },
      config: { mainConfExists: true, includesDirExists: true, includeLinePresent: true, dumpboxConfPresent: true, dumpboxConfMtime: '2026-11-18T00:00:00.000Z' },
      elevation: { euid: 1000, methods: ['pkexec', 'sudo'] },
      networks: { hostInterfaces: [] },
    };
    const prereqReady = [{ username: 'alice', exists: true, unixUsername: 'alice', uid: 1000 }];
    const passdbReady = { available: ['alice'], reason: null };
    const passdbUnverified = { available: null, reason: 'requires-root' };

    check('status: disabled is off', smbEnable.summarizeStatus({ enabled: false }).code === 'disabled');
    check('status: unprobed host is unknown', smbEnable.summarizeStatus({ enabled: true, det: null }).code === 'unknown');
    check('status: samba missing w/ apt suggests install', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: { ...detInstalled, smbSoftware: { installed: false, binary: null, version: null } } });
      return s.code === 'samba-missing' && /apt/.test(s.nextAction);
    })());
    check('status: no pkg manager is host-unavailable', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: { ...detInstalled, os: { id: 'custom', idLike: 'custom', pkgMgr: null }, smbSoftware: { installed: false, binary: null, version: null } } });
      return s.code === 'host-unavailable';
    })());
    check('status: service stopped reported honestly', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: { ...detInstalled, service: { systemdAvailable: true, active: false, state: { load: 'loaded', active: 'inactive', sub: 'dead' }, managerUnavailable: false, managerReason: null } } });
      return s.code === 'service-stopped';
    })());
    check('status: missing main conf is config-missing', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: { ...detInstalled, config: { ...detInstalled.config, mainConfExists: false } } });
      return s.code === 'config-missing';
    })());
    check('status: include absent is config-not-applied', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: { ...detInstalled, config: { ...detInstalled.config, includeLinePresent: false, dumpboxConfPresent: false } } });
      return s.code === 'config-not-applied' && s.label === 'Needs setup';
    })());
    check('status: account missing flags the user', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: detInstalled, accountPrerequisites: [{ username: 'bob', exists: false, unixUsername: null, uid: null }], passdb: passdbUnverified });
      return s.code === 'account-missing' && /bob/.test(s.detail);
    })());
    check('status: journal applied is operational', smbEnable.summarizeStatus({ enabled: true, det: detInstalled, enableState: { stage: 'applied' }, accountPrerequisites: prereqReady, passdb: passdbReady }).code === 'operational');
    check('status: external deploy w/o journal is operational-external', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: detInstalled, enableState: null, accountPrerequisites: prereqReady, passdb: passdbReady });
      return s.code === 'operational-external' && s.label === 'Enabled' && /outside DumpBox/.test(s.detail);
    })());
    check('status: stale journal with missing fragment is honest needs-setup', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: { ...detInstalled, config: { ...detInstalled.config, includeLinePresent: false, dumpboxConfPresent: false } }, enableState: { stage: 'applied' }, accountPrerequisites: prereqReady, passdb: passdbReady });
      return s.code === 'config-not-applied';
    })());
    check('status: passdb unverified reported, not guessed', (() => {
      const s = smbEnable.summarizeStatus({ enabled: true, det: detInstalled, enableState: { stage: 'applied' }, accountPrerequisites: prereqReady, passdb: passdbUnverified });
      return s.code === 'operational' && s.verified === 'not-verified' && /not verified/.test(s.detail);
    })());
  }

  console.log(`SMB enable tests passed: ${passed} checks`);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
