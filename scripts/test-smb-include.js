'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { placeGlobalInclude } = require('../backend/core/smb-include');
const smbEnable = require('../backend/core/smb-enable');

const fragment = '/etc/samba/smb.conf.d/dumpbox.conf';
const legacy = [
  '[global]',
  '   workgroup = WORKGROUP',
  '[Movies]',
  '   path = /srv/movies',
  '   guest ok = yes',
  `   include = ${fragment}`,
  '',
].join('\n');
const fixed = placeGlobalInclude(legacy, fragment);
assert.ok(fixed.endsWith(`# DumpBox SMB include (global context)\n[global]\ninclude = ${fragment}\n`), 'include must be appended inside a fresh [global] block');
assert.equal((fixed.match(new RegExp(`^include = ${fragment.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}$`, 'gm')) || []).length, 1);
// The include must follow the last section header, so no share can inherit it.
const lastSection = fixed.indexOf('[global]', fixed.indexOf('[Movies]'));
assert.ok(lastSection > fixed.indexOf('[Movies]'), 'DumpBox block must come after [Movies]');
assert.ok(fixed.indexOf(`include = ${fragment}`) > lastSection, 'include must belong to the trailing [global] block');
assert.ok(!fixed.slice(fixed.indexOf('[Movies]'), lastSection).includes(fragment), 'Movies section must not contain the DumpBox include');
assert.equal(placeGlobalInclude(fixed, fragment), fixed, 'normalization must be idempotent');

const duplicate = `${fixed}\n# DumpBox SMB enable (legacy)\ninclude = ${fragment}\n`;
const deduped = placeGlobalInclude(duplicate, fragment);
assert.equal((deduped.match(new RegExp(`^include = ${fragment.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}$`, 'gm')) || []).length, 1);
assert.equal(placeGlobalInclude('', fragment), `# DumpBox SMB include (global context)\n[global]\ninclude = ${fragment}\n`);
assert.ok(placeGlobalInclude('# no sections here\n', fragment).startsWith('# no sections here\n# DumpBox SMB include'));
assert.throws(() => placeGlobalInclude('x', 'bad\npath'), /Invalid Samba fragment path/);

const rendered = smbEnable.renderScript({
  det: { smbSoftware: { installed: true }, os: { pkgMgr: null } },
  installDeps: false,
  confText: '[global]\nsecurity = user\n[DumpBox]\npath = /tmp/dumpbox',
  binding: ['127.0.0.1'],
});
assert.ok(rendered.includes('DumpBox SMB include (global context)'));
assert.ok(rendered.includes('TMP_MAIN=$(mktemp'));
assert.ok(!rendered.includes('BEGIN { print "# DumpBox SMB include'), 'legacy script must not prepend the include');
assert.ok(rendered.includes('print "# DumpBox SMB include (global context)"; print "[global]"'), 'legacy script must append a fresh [global] block');

// Regression for the deployed defect: the fragment's globals must survive the
// main [global] section. Skipped when testparm is unavailable.
const testparm = ['/usr/sbin/testparm', '/usr/bin/testparm'].find(bin => fs.existsSync(bin));
if (testparm) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumpbox-include-'));
  const frag = path.join(dir, 'fragment.conf');
  fs.writeFileSync(frag, [
    '[global]',
    '   server string = DumpBox NAS',
    '   map to guest = Never',
    '   server min protocol = SMB2_10',
    '   smb encrypt = required',
    '[dumpbox-test]',
    '   path = /srv/dumpbox',
    '   read only = no',
    '   guest ok = no',
    '',
  ].join('\n'), { mode: 0o644 });
  const main = path.join(dir, 'smb.conf');
  const base = ['[global]', '   workgroup = WORKGROUP', '   server string = %h server (Samba, Ubuntu)', '   map to guest = Bad User', '[Movies]', '   path = /srv/movies', '   guest ok = yes', '   read only = no', ''].join('\n');
  fs.writeFileSync(main, placeGlobalInclude(base, frag), { mode: 0o644 });
  const out = spawnSync(testparm, ['-sv', main], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /server string = DumpBox NAS/);
  assert.doesNotMatch(out.stdout, /map to guest = Bad User/);
  assert.match(out.stdout, /server smb encrypt = required/);
  assert.match(out.stdout, /\[Movies\]/);
  assert.match(out.stdout, /path = \/srv\/movies/);
  assert.equal(placeGlobalInclude(fs.readFileSync(main, 'utf8'), frag), fs.readFileSync(main, 'utf8'), 'installed layout must be stable');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('testparm regression: fragment globals effective, Movies intact, idempotent.');
} else {
  console.log('testparm not available: effective-config regression skipped.');
}

console.log('SMB include placement tests passed: appended [global] block, duplicate removal, idempotence, Movies isolation, generated enable script.');
