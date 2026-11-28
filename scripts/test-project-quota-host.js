'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Focused tests for kernel project-quota host integration
 * (backend/core/project-quota-host.js). Uses a fake runner and a fake
 * /proc/mounts; nothing touches the host.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ProjectQuotaHost } = require('../backend/core/project-quota-host');

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
}

function fakeMounts(activeRoot, fsType, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-quota-host-'));
  fs.mkdirSync(path.join(dir, 'root'), { recursive: true });
  const real = path.join(dir, 'root');
  fs.writeFileSync('/tmp/dumpbox-fake-mounts', `${real} ${real} ${fsType} ${opts} 0 0\n`);
  fs.writeFileSync(path.join(dir, 'mounts'), `${real} ${real} ${fsType} ${opts} 0 0\n`);
  return { dir, real };
}

function makeHost(opts) {
  const calls = [];
  const runner = (cmd, args) => {
    calls.push({ cmd, args: args || [] });
    const key = cmd + ' ' + (args || []).join(' ');
    if (opts.failExact && opts.failExact.includes(key)) {
      return { code: 1, stdout: '', stderr: `forced failure: ${key}` };
    }
    if (cmd === 'chattr') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'lsattr') return { code: 0, stdout: `-p ${opts.projectId || 0} ${args[args.length - 1]}\n`, stderr: '' };
    if (cmd === 'setquota') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'repquota') {
      return { code: 0, stdout: `${opts.projectId || 1} -- ${opts.soft || 1024} ${opts.hard || 2048} 0 0 0 0 0\n`, stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected: ${key}` };
  };
  runner.calls = calls;
  return runner;
}

const CASES = [
  ['ext4', 'rw,relatime,prjquota', true],
  ['ext4', 'rw,relatime', false],
  ['xfs', 'rw,relatime,project_quota', true],
  ['btrfs', 'rw,relatime,prjquota', false],
];

for (const [fsType, opts, expected] of CASES) {
  const label = `${fsType}/${opts}`;
  check(`detect: ${label}`, () => {
    // activeRoot must be under a real mount entry; create a fake mounts file.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-quota-mounts-'));
    fs.mkdirSync(path.join(tmp, 'active'));
    const mountsPath = path.join(tmp, 'mounts');
    fs.writeFileSync(mountsPath, `/dev/fake ${tmp} ${fsType} ${opts} 0 0\n`);
    const orig = fs.readFileSync;
    fs.readFileSync = (p, ...rest) => (p === '/proc/mounts' ? fs.readFileSync(mountsPath, 'utf8') : orig(p, ...rest));
    try {
      const h = new ProjectQuotaHost({ activeRoot: path.join(tmp, 'active'), allowHostOps: false, runner: () => ({ code: 0, stdout: '', stderr: '' }) });
      const d = h.detect();
      assert.strictEqual(d.supported, expected, `expected supported=${expected} for ${label}`);
      assert.strictEqual(d.filesystem, fsType);
      assert.strictEqual(d.projectQuotaMounted, opts.includes('prjquota') || opts.includes('project_quota'));
    } finally {
      fs.readFileSync = orig;
    }
  });
}

check('detect: missing mount is unsupported', () => {
  const h = new ProjectQuotaHost({ activeRoot: '/var/empty/nonexistent-root', allowHostOps: false, runner: () => ({ code: 0, stdout: '', stderr: '' }) });
  const d = h.detect();
  assert.strictEqual(d.supported, false);
  assert.ok(d.reason);
});

check('applyInheritance runs chattr -p with correct args', () => {
  const runner = makeHost({ projectId: 7 });
  const h = new ProjectQuotaHost({ activeRoot: '/srv/storage', allowHostOps: true, runner });
  const ok = h.applyInheritance('/srv/storage/u1', 7);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(runner.calls[0], { cmd: 'chattr', args: ['-p', '7', '/srv/storage/u1'] });
  assert.strictEqual(h.readInheritance('/srv/storage/u1'), 7);
});

check('readInheritance returns null on failure', () => {
  const runner = makeHost({ failExact: ['lsattr -dp /x'] });
  const h = new ProjectQuotaHost({ activeRoot: '/srv/storage', allowHostOps: true, runner });
  assert.strictEqual(h.readInheritance('/x'), null);
});

check('setLimits uses setquota with project id, soft, hard, mountpoint', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-quota-limit-'));
  fs.mkdirSync(path.join(tmp, 'active'));
  const mountsPath = path.join(tmp, 'mounts');
  fs.writeFileSync(mountsPath, `/dev/fake ${tmp} ext4 rw,prjquota 0 0\n`);
  const orig = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => (p === '/proc/mounts' ? fs.readFileSync(mountsPath, 'utf8') : orig(p, ...rest));
  try {
    const runner = makeHost({ projectId: 9 });
    const h = new ProjectQuotaHost({ activeRoot: path.join(tmp, 'active'), allowHostOps: true, runner });
    const res = h.setLimits(9, 1024, 2048);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(runner.calls[0], { cmd: 'setquota', args: ['-P', '9', '-u', '0', '1024', '2048', tmp] });
    const limits = h.readLimits(9);
    assert.deepStrictEqual(limits, { soft: 1024, hard: 2048 });
  } finally {
    fs.readFileSync = orig;
  }
});

check('rollback undoes inheritance and limits in reverse order', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-quota-rb-'));
  fs.mkdirSync(path.join(tmp, 'active'));
  const mountsPath = path.join(tmp, 'mounts');
  fs.writeFileSync(mountsPath, `/dev/fake ${tmp} ext4 rw,prjquota 0 0\n`);
  const orig = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => (p === '/proc/mounts' ? fs.readFileSync(mountsPath, 'utf8') : orig(p, ...rest));
  try {
    const runner = makeHost({ projectId: 3 });
    const h = new ProjectQuotaHost({ activeRoot: path.join(tmp, 'active'), allowHostOps: true, runner });
    h.applyInheritance(path.join(tmp, 'active', 'u1'), 3);
    h.setLimits(3, 1024, 2048);
    const undone = h.rollback();
    assert.ok(undone.length === 2, `expected 2 undo ops, got ${undone.length}`);
    // Journal is LIFO: the most recent op (setquota) is undone first.
    assert.deepStrictEqual(runner.calls[2], { cmd: 'setquota', args: ['-P', '3', '-u', '0', '0', '0', tmp] });
    assert.deepStrictEqual(runner.calls[3], { cmd: 'chattr', args: ['-p', '0', path.join(tmp, 'active', 'u1')] });
  } finally {
    fs.readFileSync = orig;
  }
});

check('summary reports truthfully when unsupported', () => {
  const h = new ProjectQuotaHost({ activeRoot: '/srv/storage', allowHostOps: false, runner: () => ({ code: 0, stdout: '', stderr: '' }) });
  const s = h.summary();
  assert.strictEqual(s.enforced, 'reservation-based');
  assert.strictEqual(s.allowHostOps, false);
});

check('host ops are refused unless explicitly enabled', () => {
  const h = new ProjectQuotaHost({ activeRoot: '/srv/storage', allowHostOps: false, runner: () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.throws(() => h.applyInheritance('/srv/storage/u1', 1), /not enabled/);
  assert.throws(() => h.setLimits(1, 1, 1), /not enabled/);
});

console.log(`Project-quota host tests passed: ${passed}/${passed}`);
if (process.exitCode) process.exit(process.exitCode);
