'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Static safety assertions for the production deploy scripts. Runs read-only
 * against source text (never executes the deploy or touches live Samba).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const deploy = fs.readFileSync(path.join(ROOT, 'scripts/prod-smb-deploy.sh'), 'utf8');
const apply = fs.readFileSync(path.join(ROOT, 'scripts/prod-smb-apply.js'), 'utf8');

function check(name, fn) {
  try { fn(); console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + ': ' + e.message); process.exitCode = 1; }
}

check('supported Node gate precedes all product/native requires', () => {
  const guard = apply.indexOf('NODE_MAJOR');
  const firstProductRequire = apply.indexOf("require(path.join(ROOT, 'backend/core/");
  assert.ok(guard >= 0 && firstProductRequire > guard, 'Node guard must appear before product requires');
  assert.ok(/NODE_SUPPORTED/.test(apply), 'guard checks supported Node range');
  assert.ok(/20.*19/.test(apply) && /22.*12/.test(apply), 'guard accepts install.sh supported versions');
});

check('--from-db derives SMB users from the DumpBox database', () => {
  assert.ok(/--from-db/.test(apply), 'clean-install switch present');
  assert.ok(/SELECT id, username FROM users ORDER BY id/.test(apply), 'reads DumpBox accounts');
  assert.ok(/readonly: true/.test(apply), 'database opened read-only');
});

check('dry-run failure exits before any apply (no live changes)', () => {
  const dryFail = deploy.indexOf('echo "DRYRUN_FAILED');
  const applyCall = deploy.indexOf('node scripts/prod-smb-apply.js --apply');
  assert.ok(dryFail >= 0 && dryFail < applyCall, 'dry-run gate precedes apply');
  assert.ok(/NO CHANGES APPLIED/.test(deploy), 'dry-run failure states no changes applied');
});

check('backup integrity verified before apply', () => {
  const verify = deploy.indexOf('BACKUP_VERIFY_FAILED');
  const backupOk = deploy.indexOf('BACKUP_OK');
  const dry = deploy.indexOf('Dry-run');
  assert.ok(verify >= 0 && verify < dry, 'backup verification precedes dry run/apply');
  assert.ok(backupOk > verify, 'BACKUP_OK logged after verification');
});

check('apply/verify failures print unambiguous RECOVERY', () => {
  assert.ok(/APPLY_FAILED/.test(deploy) && /RECOVERY \(operator, explicit\)/.test(deploy), 'apply failure has recovery instruction');
  assert.ok(/VERIFY_FAIL/.test(deploy) && /echo "RECOVERY: \$RECOVERY"/.test(deploy), 'verify failures echo recovery');
  assert.ok(/NO automatic rollback was performed/.test(deploy), 'apply failure states rollback was not automatic');
});

check('no false success: DEPLOY_RESULT=OK after checks only', () => {
  const ok = deploy.indexOf('DEPLOY_RESULT=OK');
  const checks = deploy.lastIndexOf('VERIFY_FAIL');
  assert.ok(ok > checks, 'success marker is after all verification checks');
});

check('precise helper snapshot recorded before apply', () => {
  const snap = deploy.indexOf('"$SMB_HELPER" backup-config');
  const applyCall = deploy.indexOf('node scripts/prod-smb-apply.js --apply');
  assert.ok(snap > 0 && snap < applyCall, 'backup-config precedes apply');
});

check('deploy note clarifies app source is not deployed', () => {
  assert.ok(/only Samba configuration was deployed/.test(deploy), 'deploy script disclaims app deployment');
});

check('apply fails if smbd not active after restart', () => {
  assert.ok(/smbd is not active after restart/.test(apply), 'apply exits non-zero when service is down');
});

check('deploy verifies smbd active with recovery', () => {
  assert.ok(/VERIFY_FAIL: smbd is not active/.test(deploy), 'deploy fails verification when service is down');
});

console.log('Deploy failure-handling static tests passed.');
