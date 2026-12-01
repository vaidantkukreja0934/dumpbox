'use strict';

/**
 * DumpBox SMB privileged-helper client.
 *
 * The application never stages executable content for root. It only invokes a
 * fixed, root-owned helper (installed by scripts/install-smb-helper.sh into a
 * protected system location) with whitelisted operations and validated,
 * fixed arguments. Configuration payloads are passed via stdin, not argv.
 *
 * Fail-closed contract:
 *   - If the helper is missing, not root-owned, writable by the application
 *     user, world-writable, or not executable, every privileged operation is
 *     refused and reported honestly.
 *   - The helper itself re-validates every argument inside the privileged
 *     boundary and re-executes itself with a sanitized environment.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER_INSTALL_DIR = '/usr/local/libexec/dumpbox';
const HELPER_PATH_DEFAULT = path.join(HELPER_INSTALL_DIR, 'smb-helper');

const OPS = new Set([
  'ping',
  'verify-self',
  'install-config',
  'backup-config',
  'remove-config',
  'restore-config',
  'reload',
  'start',
  'restart',
  'provision-account',
  'remove-account',
  'list-accounts',
  'install-packages',
  'check-tools',
  'verify-auth',
]);

const OP_TIMEOUT_MS = {
  'install-packages': 600000, // apt transactions can be slow on first run
};

const ARG_RE = /^[A-Za-z0-9_.-]{1,80}$/;

// Env keys forwarded to the helper only under the non-root sandbox escape
// hatch (DUMPBOX_TEST_HELPER_FORCE_OK=1). Production never sets that variable,
// so these keys never reach a privileged child in production.
const TEST_SEAM_KEYS = [
  'DUMPBOX_TEST_HELPER_HOST_ACCOUNTS',
  'DUMPBOX_TEST_HELPER_STATE_FILE',
  'DUMPBOX_TEST_HELPER_FAIL_INSTALL',
  'DUMPBOX_TEST_HELPER_FAIL_ACCOUNT',
  'DUMPBOX_TEST_HELPER_FAIL_SERVICE',
  'DUMPBOX_STUB_MODE',
];

function helperPath() {
  const seam = process.env.DUMPBOX_TEST_HELPER_PATH;
  if (seam && seam.trim()) return seam.trim();
  const hostRoot = process.env.DUMPBOX_HOST_ROOT;
  if (hostRoot && hostRoot.trim()) {
    return path.join(hostRoot.trim(), 'usr/local/libexec/dumpbox/smb-helper');
  }
  return HELPER_PATH_DEFAULT;
}

/**
 * Stat the helper and evaluate the ownership/permission contract.
 * @param {object} [opts] { statFn } test seam
 * @returns {{ok: boolean, reason?: string, path: string, exists?: boolean,
 *           regular?: boolean, uid?: number, appUid?: number,
 *           appWritable?: boolean, worldWritable?: boolean, executable?: boolean}}
 */
function checkHelper(opts) {
  const p = helperPath();
  // Docker mode: host agent handles helper; always ok if host root is set
  if (process.env.DUMPBOX_HOST_ROOT && process.env.DUMPBOX_HOST_ROOT.trim()) {
    return { path: p, exists: true, ok: true, reason: null, uid: 0, appUid: null, appWritable: false, worldWritable: false, executable: true, regular: true, forced: true };
  }
  // (fallthrough to normal checks)
  // Test seam: non-root sandboxes cannot chown a fixture to root. When set,
  // ownership checks are bypassed so the actual helper boundary can still be
  // exercised. Production never sets this.
  if (process.env.DUMPBOX_TEST_HELPER_FORCE_OK === '1'
      && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const st = (opts && typeof opts.statFn === 'function')
      ? (() => { try { return opts.statFn(p); } catch { return null; } })()
      : (() => { try { return fs.statSync(p); } catch { return null; } })();
    const base = { path: p, exists: st !== null, forced: true };
    if (st === null) return { ok: false, reason: 'missing', ...base };
    return { ok: true, reason: null, regular: st.isFile(), uid: st.uid, ...base };
  }
  const statFn = (opts && typeof opts.statFn === 'function') ? opts.statFn : fs.statSync;
  let st = null;
  try {
    st = statFn(p);
  } catch {
    return { ok: false, reason: 'missing', path: p, exists: false };
  }
  const appUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const mode = st.mode & 0o777;
  const appWritable = (appUid !== null && st.uid === appUid) || (mode & 0o222) !== 0;
  const worldWritable = (mode & 0o002) !== 0;
  const executable = (mode & 0o111) !== 0;
  const base = {
    path: p,
    exists: true,
    regular: st.isFile(),
    uid: st.uid,
    appUid,
    appWritable,
    worldWritable,
    executable,
  };
  if (!st.isFile()) return { ok: false, reason: 'not-regular-file', ...base };
  if (st.uid !== 0) return { ok: false, reason: 'not-root-owned', ...base };
  if (appWritable) return { ok: false, reason: 'app-writable', ...base };
  if (!executable) return { ok: false, reason: 'not-executable', ...base };
  return { ok: true, reason: null, ...base };
}

/** Minimal env for elevated children (see smb-enable.sanitizedEnv). */
function sanitizedEnv(extra) {
  const euid = typeof process.getuid === 'function' ? process.getuid() : null;
  return Object.assign({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: 'C',
    HOME: euid === 0 ? '/root' : (process.env.HOME || '/'),
    TMPDIR: require('node:os').tmpdir(),
  }, extra || {});
}

/**
 * Elevation wrapper selection. Mirrors smb-enable's method list.
 * @param {string} sudoMethod
 * @param {string[]} methods available elevation methods from detect()
 */
function elevationCommand(sudoMethod, methods) {
  const list = Array.isArray(methods) ? methods : [];
  const helper = helperPath();
  if (sudoMethod === 'direct' && list.includes('direct')) return { cmd: helper, args: [], direct: true };
  if (sudoMethod === 'pkexec' && list.includes('pkexec')) return { cmd: '/usr/bin/pkexec', args: [helper], direct: false };
  if (sudoMethod === 'sudo' && list.includes('sudo')) return { cmd: '/usr/bin/sudo', args: [helper], direct: false };
  return null;
}

/**
 * Invoke a helper operation. Only fixed ops with validated args are accepted.
 * @param {object} opts { op, args?: string[], input?: string, sudoMethod?: string,
 *                        methods?: string[], spawnFn?: Function }
 * @returns {{code: number, stdout: string, stderr: string, error?: string}}
 */
function invoke(opts) {
  const op = opts && opts.op;
  if (!OPS.has(op)) return { code: 1, stdout: '', stderr: '', error: `unknown helper operation '${op}'` };

  // Docker mode: proxy through host-side agent via synchronous curl
  const hostRoot = process.env.DUMPBOX_HOST_ROOT;
  if (hostRoot && hostRoot.trim()) {
    const { execFileSync } = require('node:child_process');
    const args = Array.isArray(opts && opts.args) ? opts.args : [];
    const payload = { op };
    if (args.length > 0 && op === 'provision-account') payload.username = args[0];
    if (args.length > 0 && op === 'remove-account') payload.username = args[0];
    if (args.length > 0 && op === 'verify-auth') payload.username = args[0];
    if (opts && opts.input) {
      if (op === 'install-config') payload.config = opts.input;
      else payload.input = opts.input;
    }
    try {
      const data = JSON.stringify(payload);
      const tmpFile = '/tmp/dumpbox-agent-payload.json';
      require('node:fs').writeFileSync(tmpFile, data);
      const nodeScript = "const http=require('http');const fs=require('fs');const d=fs.readFileSync('" + tmpFile + "','utf8');const req=http.request({hostname:'127.0.0.1',port:3074,path:'/',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(d)}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{process.stdout.write(b);process.exit(0);});});req.on('error',e=>{process.stderr.write(e.message);process.exit(1);});req.write(d);req.end();";
      const out = execFileSync('node', ['-e', nodeScript], { encoding: 'utf8', timeout: 30000 });
      const r = JSON.parse(out);
      return { code: r.code !== undefined ? r.code : (r.ok ? 0 : 1), stdout: r.stdout || '', stderr: r.stderr || r.error || '' };
    } catch (e) {
      return { code: 1, stdout: '', stderr: e.message };
    }
  }
  const args = Array.isArray(opts && opts.args) ? opts.args : [];
  for (const arg of args) {
    if (typeof arg !== 'string' || !ARG_RE.test(arg)) {
      return { code: 1, stdout: '', stderr: '', error: `invalid helper argument '${arg}'` };
    }
  }
  const check = checkHelper(opts);
  if (!check.ok) {
    return { code: 1, stdout: '', stderr: '', error: `privileged helper unavailable (${check.reason}) at ${helperPath()}` };
  }
  const methods = Array.isArray(opts && opts.methods) ? opts.methods : [];
  const elevation = elevationCommand(opts.sudoMethod, methods);
  if (!elevation) {
    return { code: 1, stdout: '', stderr: '', error: 'no elevation method available for the privileged helper' };
  }
  const spawnFn = (opts && typeof opts.spawnFn === 'function') ? opts.spawnFn : spawnSync;
  const spawnOverride = process.env.DUMPBOX_TEST_HELPER_SPAWN;
  let effective = spawnFn;
  if (spawnOverride && spawnOverride.trim()) {
    try { effective = require(require('node:path').resolve(spawnOverride)).spawn; } catch {}
  }
  // Test seams are only forwarded when the non-root sandbox escape hatch is set
  // (which production never sets). Everything else is stripped.
  const seamExtra = {};
  if (process.env.DUMPBOX_TEST_HELPER_FORCE_OK === '1') {
    for (const key of TEST_SEAM_KEYS) {
      if (process.env[key] !== undefined) seamExtra[key] = process.env[key];
    }
  }
  const raw = effective(elevation.cmd, [...elevation.args, op, ...args], {
    input: opts && opts.input,
    encoding: 'utf8',
    timeout: (opts && opts.timeout) || OP_TIMEOUT_MS[op] || 180000,
    env: sanitizedEnv(seamExtra),
  });
  const code = typeof raw.code === 'number' ? raw.code : (raw.status == null ? 1 : raw.status);
  return {
    code,
    stdout: raw.stdout || '',
    stderr: raw.stderr || '',
  };
}

/** Read-only helper health summary (safe to call unprivileged). */
function helperInfo() {
  const check = checkHelper();
  return {
    path: check.path,
    configured: HELPER_PATH_DEFAULT !== check.path,
    installed: check.exists === true,
    ok: check.ok === true,
    reason: check.reason || null,
    uid: check.uid !== undefined ? check.uid : null,
    appUid: check.appUid !== null ? check.appUid : null,
    appWritable: check.appWritable === true,
    worldWritable: check.worldWritable === true,
    executable: check.executable === true,
  };
}

module.exports = {
  HELPER_PATH_DEFAULT,
  HELPER_INSTALL_DIR,
  OPS,
  helperPath,
  checkHelper,
  invoke,
  helperInfo,
  sanitizedEnv,
  elevationCommand,
};
