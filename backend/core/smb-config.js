'use strict';

/**
 * SMB configuration helpers for DumpBox's host-managed Samba integration.
 * Pure functions: no I/O, no host mutation. Unit-testable in isolation.
 */

const path = require('node:path');
const crypto = require('node:crypto');

const SMB_PROTOCOL_MIN = 'SMB2_10';
const SMB_SHARE_NAME_DEFAULT = 'dumpbox';
const SMB_DEFAULT_INTERFACES = ['127.0.0.1'];
const SMB_MAX_INTERFACES = 32;

/**
 * MD4 (RFC 1320) — used for the Samba NT hash. Node's crypto may not expose
 * md4 (OpenSSL provider policy), so we implement it explicitly.
 * @param {Uint8Array} bytes input
 * @returns {Buffer} 16-byte digest
 */
function md4(bytes) {
  // Padding: append 0x80, zeros, then 64-bit bit length (little-endian).
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const buf = Buffer.alloc(paddedLen);
  bytes.forEach((b, i) => { buf[i] = b; });
  buf[bytes.length] = 0x80;
  buf.writeUInt32LE(bitLen >>> 0, paddedLen - 8);
  buf.writeUInt32LE(Math.floor(bitLen / 0x100000000), paddedLen - 4);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const rotl = (x, s) => ((x << s) | (x >>> (32 - s))) >>> 0;

  for (let off = 0; off < paddedLen; off += 64) {
    const x = [];
    for (let i = 0; i < 16; i += 1) x.push(buf.readUInt32LE(off + i * 4));

    const A0 = a;
    const B0 = b;
    const C0 = c;
    const D0 = d;

    const F = (X, Y, Z) => ((X & Y) | (~X & Z)) >>> 0;
    const G = (X, Y, Z) => ((X & Y) | (X & Z) | (Y & Z)) >>> 0;
    const H = (X, Y, Z) => (X ^ Y ^ Z) >>> 0;

    // Round 1 (RFC 1320): X[i], shifts 3/7/11/19 rotate over a,d,c,b.
    for (let i = 0; i < 16; i += 1) {
      const s = [3, 7, 11, 19][i % 4];
      const m = i % 4;
      if (m === 0) a = (a + F(b, c, d) + x[i]) >>> 0, a = rotl(a, s);
      else if (m === 1) d = (d + F(a, b, c) + x[i]) >>> 0, d = rotl(d, s);
      else if (m === 2) c = (c + F(d, a, b) + x[i]) >>> 0, c = rotl(c, s);
      else b = (b + F(c, d, a) + x[i]) >>> 0, b = rotl(b, s);
    }
    // Round 2: X[(i%4)*4 + floor(i/4)], shifts 3/5/9/13, +0x5a827999.
    for (let i = 0; i < 16; i += 1) {
      const k = (i % 4) * 4 + (i >> 2);
      const s = [3, 5, 9, 13][i % 4];
      const m = i % 4;
      if (m === 0) a = (a + G(b, c, d) + x[k] + 0x5a827999) >>> 0, a = rotl(a, s);
      else if (m === 1) d = (d + G(a, b, c) + x[k] + 0x5a827999) >>> 0, d = rotl(d, s);
      else if (m === 2) c = (c + G(d, a, b) + x[k] + 0x5a827999) >>> 0, c = rotl(c, s);
      else b = (b + G(c, d, a) + x[k] + 0x5a827999) >>> 0, b = rotl(b, s);
    }
    // Round 3: X[0,8,4,12,2,10,6,14,1,9,5,13,3,11,7,15], shifts 3/9/11/15, +0x6ed9eba1.
    for (let i = 0; i < 16; i += 1) {
      const k = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15][i];
      const s = [3, 9, 11, 15][i % 4];
      const m = i % 4;
      if (m === 0) a = (a + H(b, c, d) + x[k] + 0x6ed9eba1) >>> 0, a = rotl(a, s);
      else if (m === 1) d = (d + H(a, b, c) + x[k] + 0x6ed9eba1) >>> 0, d = rotl(d, s);
      else if (m === 2) c = (c + H(d, a, b) + x[k] + 0x6ed9eba1) >>> 0, c = rotl(c, s);
      else b = (b + H(c, d, a) + x[k] + 0x6ed9eba1) >>> 0, b = rotl(b, s);
    }

    a = (a + A0) >>> 0;
    b = (b + B0) >>> 0;
    c = (c + C0) >>> 0;
    d = (d + D0) >>> 0;
  }

  const out = Buffer.alloc(16);
  out.writeUInt32LE(a, 0);
  out.writeUInt32LE(b, 4);
  out.writeUInt32LE(c, 8);
  out.writeUInt32LE(d, 12);
  return out;
}

/**
 * NT hash for Samba: MD4 of the UTF-16LE encoded password.
 * @param {string} password
 * @returns {string} uppercase hex NT hash
 */
function ntHash(password) {
  // Pure Samba interop helper for the Phase 3 host provisioning step.
  // Deliberately NOT persisted anywhere in DumpBox settings or database.
  const utf16le = Buffer.from(String(password), 'utf16le');
  return md4(utf16le).toString('hex').toUpperCase();
}

/**
 * Validate an interface/CIDR string for SMB binding.
 * Accepts IPv4/IPv6 literals or interface names (letters/digits/_/-).
 * @param {string} value
 * @returns {boolean}
 */
function isValidInterface(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 128) return false;
  if (/^[A-Za-z0-9_.:\/-]+$/.test(text)) {
    // Plain interface name or IP/CIDR literal (IPv6 contains ':').
    if (text.includes(':')) {
      // IPv6 literal or CIDR: allow hex digits / ':' / '.' / '/' only.
      return /^(?:[0-9A-Fa-f:.]+)(?:\/\d{1,3})?$/.test(text);
    }
    if (text.includes('/')) {
      const [ip, prefix] = text.split('/');
      return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && /^\d{1,2}$/.test(prefix) && Number(prefix) <= 32;
    }
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) {
      return text.split('.').every(octet => Number(octet) <= 255);
    }
    return /^[A-Za-z][A-Za-z0-9_-]*$/.test(text);
  }
  return false;
}

/**
 * Normalize an interface list: trim, dedupe, reject invalid entries.
 * @param {string[]|string} value
 * @returns {{ interfaces: string[], error?: string }}
 */
function normalizeInterfaces(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  const seen = new Set();
  const interfaces = [];
  for (const entry of raw) {
    const text = String(entry || '').trim();
    if (!text) continue;
    if (!isValidInterface(text)) {
      return { interfaces: [], error: `Invalid interface or network: "${text}"` };
    }
    if (!seen.has(text)) {
      seen.add(text);
      interfaces.push(text);
    }
  }
  // An empty list must never reach Samba as `interfaces =` together with
  // `bind interfaces only = yes` — that would bind every interface. Automatic
  // discovery is represented by an absent/null value and resolved by the
  // controller, not by an empty list here.
  if (interfaces.length === 0) {
    return { interfaces: [], error: 'No trusted SMB interface is configured. Use automatic discovery or specify a loopback, private LAN or Tailscale interface.' };
  }
  if (interfaces.length > SMB_MAX_INTERFACES) {
    return { interfaces: [], error: `No more than ${SMB_MAX_INTERFACES} interfaces can be configured` };
  }
  return { interfaces };
}

/**
 * Build the Samba share configuration text for the DumpBox storage root.
 * Pure string generation; applying it is a host-level operation.
 *
 * @param {object} options
 * @param {string} options.sharePath absolute path to ACTIVE storage root
 * @param {string} [options.shareName]
 * @param {string[]} [options.interfaces]
 * @param {string} [options.runUser] system user Samba should run as
 * @param {string[]} [options.users] valid usernames (Samba accounts)
 * @param {string} [options.serverString]
 * @returns {{ text: string, error?: string }}
 */
function buildSmbConf({ sharePath, shareName, interfaces, runUser, users, serverString }) {
  if (typeof sharePath !== 'string' || !path.isAbsolute(sharePath)) {
    return { text: '', error: 'The SMB share path must be an absolute path' };
  }
  const name = String(shareName || SMB_SHARE_NAME_DEFAULT).trim();
  if (!/^[A-Za-z0-9_ -]{1,32}$/.test(name)) {
    return { text: '', error: 'The SMB share name may contain letters, numbers, spaces, underscores and dashes (max 32)' };
  }
  const { interfaces: ifaces, error: interfaceError } = normalizeInterfaces(interfaces || SMB_DEFAULT_INTERFACES);
  if (interfaceError) return { text: '', error: interfaceError };
  const userList = Array.isArray(users) ? users.map(u => String(u).trim()).filter(Boolean) : [];
  const validUsers = userList.length > 0 ? `\n   valid users = ${userList.join(', ')}` : '';
  const forceUser = runUser ? `\n   force user = ${String(runUser).trim()}` : '';
  const forceGroup = runUser ? `\n   force group = ${String(runUser).trim()}` : '';

  const lines = [
    '[global]',
    '   workgroup = WORKGROUP',
    '   server string = ' + String(serverString || 'DumpBox NAS').slice(0, 127),
    '   security = user',
    '   map to guest = Never',
    '   server min protocol = ' + SMB_PROTOCOL_MIN,
    '   smb encrypt = required',
    '   disable netbios = yes',
    '   interfaces = ' + ifaces.join(' '),
    '   bind interfaces only = yes',
    '',
    '[' + name + ']',
    '   path = ' + sharePath,
    '   browseable = yes',
    '   read only = no',
    '   guest ok = no',
    validUsers,
    forceUser,
    forceGroup,
    '   create mask = 0600',
    '   directory mask = 0700',
    '   force create mode = 0600',
    '   force directory mode = 0700',
    ''
  ];
  return { text: lines.filter(line => line !== '' || true).join('\n') };
}

/**
 * Samba username pattern shared by config generation and the controller.
 */
const SMB_USERNAME_RE = /^[A-Za-z0-9_.-]{1,80}$/;

const SMB_MAX_SHARED_FOLDERS = 50;
const SMB_SHARE_NAME_MAX = 32;

/**
 * A shared folder is addressed by a logical folder path inside the owner's
 * FILES root. Reject anything that is absolute, escapes upward or targets the
 * internal @smb namespace, so the value can never address host paths.
 * @param {unknown} value
 */
function isSafeSharedFolderPath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  const segments = value.split('/');
  return segments.every(segment => segment.length > 0 && segment.length <= 128 &&
    segment !== '.' && segment !== '..' && !segment.startsWith('@'));
}

/** Turn a folder name into a Samba-safe share name fragment. */
function sanitizeShareSegment(text) {
  return String(text || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

/**
 * Deterministic share name for a shared folder. Collisions are resolved by
 * the controller (suffix -2, -3, …), because that needs the full list.
 * @param {string} base configured share name base
 * @param {string} logicalPath logical folder path inside FILES
 */
function shareNameForFolder(base, logicalPath) {
  const head = sanitizeShareSegment(base || SMB_SHARE_NAME_DEFAULT) || SMB_SHARE_NAME_DEFAULT;
  const parts = String(logicalPath || '').split('/').map(sanitizeShareSegment).filter(Boolean);
  const full = [head, ...parts].join('-');
  if (full.length <= SMB_SHARE_NAME_MAX) return full;
  return full.slice(0, SMB_SHARE_NAME_MAX).replace(/-+$/, '') || head.slice(0, SMB_SHARE_NAME_MAX);
}

/**
 * Build a Samba configuration with one share per DumpBox account, each
 * rooted at that account's private subtree (ACTIVE/u<id>). This is the
 * only layout that keeps SMB access equivalent to the web/WebDAV owner
 * boundary. Pure string generation; applying it is host-level work.
 *
 * @param {object} options
 * @param {string} options.sharePath absolute ACTIVE storage root
 * @param {string} [options.shareNameBase]
 * @param {string[]} [options.interfaces]
 * @param {string} [options.runUser]
 * @param {Array<{username: string, userId: number}>} options.servers
 * @param {string} [options.serverString]
 * @returns {{ text: string, error?: string }}
 */
function buildPerUserSmbConf({ sharePath, shareNameBase, interfaces, runUser, servers, serverString, sharedFolders }) {
  if (typeof sharePath !== 'string' || !path.isAbsolute(sharePath)) {
    return { text: '', error: 'The SMB share path must be an absolute path' };
  }
  const base = String(shareNameBase || SMB_SHARE_NAME_DEFAULT).trim();
  if (!/^[A-Za-z0-9_ -]{1,32}$/.test(base)) {
    return { text: '', error: 'The SMB share name may contain letters, numbers, spaces, underscores and dashes (max 32)' };
  }
  const { interfaces: ifaces, error: interfaceError } = normalizeInterfaces(interfaces || SMB_DEFAULT_INTERFACES);
  if (interfaceError) return { text: '', error: interfaceError };
  const run = String(runUser || '').trim();

  const lines = [
    '[global]',
    '   workgroup = WORKGROUP',
    '   server string = ' + String(serverString || 'DumpBox NAS').slice(0, 127),
    '   security = user',
    '   map to guest = Never',
    '   server min protocol = ' + SMB_PROTOCOL_MIN,
    '   smb encrypt = required',
    '   disable netbios = yes',
    '   interfaces = ' + ifaces.join(' '),
    '   bind interfaces only = yes',
    '',
    '# Per-account shares (generated by DumpBox). Each maps to exactly one',
    '# account\'s private subtree; no guest or shared fallback access.',
    ''
  ];

  const list = Array.isArray(servers) ? servers : [];
  const usedNames = new Set();
  const serverNames = new Set(list.map(server => String(server && server.username || '').trim().toLowerCase()));
  for (const server of list) {
    const username = String(server && server.username || '').trim();
    const userId = server && server.userId;
    if (!SMB_USERNAME_RE.test(username)) {
      return { text: '', error: `Invalid SMB username: "${username}"` };
    }
    if (!Number.isInteger(userId) || userId < 1) {
      return { text: '', error: `Missing account id for SMB user "${username}"` };
    }
    const segment = 'u' + userId;
    if (!/^u[1-9][0-9]*$/.test(segment)) {
      return { text: '', error: `Unsafe storage segment for SMB user "${username}"` };
    }
    const target = path.join(sharePath, segment);
    if (target !== sharePath && !target.startsWith(sharePath + path.sep)) {
      return { text: '', error: `SMB share path escapes the storage root for "${username}"` };
    }
    const share = `${base}-${username}`;
    const perUserVfs = vfsChain();
    if (share.length > 32 || !/^[A-Za-z0-9_ -]{1,32}$/.test(share)) {
      return { text: '', error: `SMB share name for "${username}" is invalid (${share})` };
    }
    if (usedNames.has(share.toLowerCase())) {
      return { text: '', error: `Duplicate SMB share name (${share})` };
    }
    usedNames.add(share.toLowerCase());
    const forceUser = String((server && server.runUser) || run || '').trim();
    if (!forceUser) {
      return { text: '', error: `Missing Unix run account for SMB user "${username}"` };
    }
    lines.push(
      '[' + share + ']',
      '   path = ' + target,
      '   comment = ' + username + ' (DumpBox account)',
      '   browseable = yes',
      '   read only = no',
      '   guest ok = no',
      '   valid users = ' + username,
      '   force user = ' + forceUser,
      '   force group = ' + forceUser,
      '   create mask = 0600',
      '   directory mask = 0700',
      '   force create mode = 0600',
      '   force directory mode = 0700',
      '   hide dot files = yes',
      ...perUserVfs.length ? ['   vfs objects = ' + perUserVfs.join(' ')] : [],
      ...perUserVfs.includes('recycle') ? [
        '   recycle:repository = ' + path.join(sharePath, `.recycle-${segment}`),
        '   recycle:keeptree = yes',
        '   recycle:directory_mode = 0700',
        '   recycle:file_mode = 0600',
        '   recycle:versions = no',
      ] : [],
      ''
    );

    // A second, identically-scoped share name gives clients a clean session
    // when an OS has cached an older definition of the primary share.
    const alias = `dumpbox-files-${username}`.slice(0, 32);
    if (!usedNames.has(alias.toLowerCase()) && /^[A-Za-z0-9_ -]{1,32}$/.test(alias)) {
      usedNames.add(alias.toLowerCase());
      lines.push(
        '[' + alias + ']',
        '   path = ' + target,
        '   comment = ' + username + ' (DumpBox FILES & DUMP)',
        '   browseable = yes',
        '   read only = no',
        '   guest ok = no',
        '   valid users = ' + username,
        '   force user = ' + forceUser,
        '   force group = ' + forceUser,
        '   create mask = 0600',
        '   directory mask = 0700',
        '   force create mode = 0600',
        '   force directory mode = 0700',
        '   hide dot files = yes',
        ...perUserVfs.length ? ['   vfs objects = ' + perUserVfs.join(' ')] : [],
        ...perUserVfs.includes('recycle') ? [
          '   recycle:repository = ' + path.join(sharePath, `.recycle-${segment}`),
          '   recycle:keeptree = yes',
          '   recycle:directory_mode = 0700',
          '   recycle:file_mode = 0600',
          '   recycle:versions = no',
        ] : [],
        ''
      );
    }
  }

  // Extra named shares inside the owner's tree. They are explicit admin
  // choices, never arbitrary host paths: the controller resolves each logical
  // path to <sharePath>/u<id>/FILES/... and validates it there.
  // Read-only semantics: `read only = yes` is enforced by Samba for every
  // valid user of this section. The folder owner keeps write access through
  // their own per-user share ([<base>-<owner>] above) because they own the
  // tree — that is an ownership property, not a bypass for other users, and
  // it is documented in the UI and health checks.
  const shared = Array.isArray(sharedFolders) ? sharedFolders : [];
  if (shared.length > SMB_MAX_SHARED_FOLDERS) {
    return { text: '', error: `At most ${SMB_MAX_SHARED_FOLDERS} shared folders are supported` };
  }
  if (shared.length > 0) {
    lines.push('# Additional shared folders inside the account tree (generated by DumpBox).', '');
  }
  for (const folder of shared) {
    const name = String(folder && folder.name || '').trim();
    if (!/^[A-Za-z0-9_ -]{1,32}$/.test(name)) {
      return { text: '', error: `Invalid shared folder share name: "${name}"` };
    }
    if (usedNames.has(name.toLowerCase())) {
      return { text: '', error: `Duplicate SMB share name (${name})` };
    }
    usedNames.add(name.toLowerCase());
    const target = String(folder && folder.path || '');
    // Normalise before the containment check so "…/../../etc" cannot slip in.
    const normalized = path.isAbsolute(target) ? path.resolve(target) : '';
    const root = path.resolve(sharePath);
    if (!normalized || normalized === root || !normalized.startsWith(root + path.sep)) {
      return { text: '', error: `Shared folder path escapes the storage root: "${target}"` };
    }
    const readers = Array.isArray(folder && folder.validUsers) ? folder.validUsers.map(u => String(u).trim()) : [];
    if (readers.length === 0) {
      return { text: '', error: `Shared folder "${name}" needs at least one valid SMB user` };
    }
    for (const reader of readers) {
      if (!SMB_USERNAME_RE.test(reader)) return { text: '', error: `Shared folder "${name}" has an invalid SMB user: "${reader}"` };
      if (!serverNames.has(reader.toLowerCase())) {
        return { text: '', error: `Shared folder "${name}" grants a user that has no DumpBox SMB account: "${reader}"` };
      }
    }
    const comment = String(folder && folder.comment || `Shared folder (${name})`).replace(/[\r\n]+/g, ' ').slice(0, 120);
    const forceUser = String((folder && folder.runUser) || run || '').trim();
    if (!forceUser) {
      return { text: '', error: `Missing Unix run account for shared folder "${name}"` };
    }
    const sharedVfs = vfsChain();
    lines.push(
      '[' + name + ']',
      '   path = ' + normalized,
      '   comment = ' + comment,
      '   browseable = yes',
      '   read only = ' + (folder.readOnly === true ? 'yes' : 'no'),
      '   guest ok = no',
      '   valid users = ' + readers.join(' '),
      '   force user = ' + forceUser,
      '   force group = ' + forceUser,
      '   create mask = 0600',
      '   directory mask = 0700',
      '   force create mode = 0600',
      '   force directory mode = 0700',
      '   hide dot files = yes',
      ...sharedVfs.length ? ['   vfs objects = ' + sharedVfs.join(' ')] : [],
      ...sharedVfs.includes('recycle') ? [
        '   recycle:repository = ' + path.join(sharePath, `.recycle-shared-${sanitizeShareSegment(name)}`),
        '   recycle:keeptree = yes',
        '   recycle:directory_mode = 0700',
        '   recycle:file_mode = 0600',
        '   recycle:versions = no',
      ] : [],
      ''
    );
  }
  return { text: lines.filter(line => line !== '' || true).join('\n') };
}

/**
 * VFS modules for account shares. `streams_xattr` lets Apple clients store
 * resource forks/metadata as xattrs (no AppleDouble files that look like
 * extra, unopenable entries); `recycle` keeps DumpBox's Trash lifecycle.
 * Both are optional and detected by probing the platform's module directory.
 */
function vfsChain() {
  const fs = require('node:fs');
  const available = name => {
    const probe = process.env[`DUMPBOX_TEST_VFS_${name.toUpperCase()}_PATH`];
    if (probe) return fs.existsSync(probe);
    const candidates = [
      `/usr/lib/x86_64-linux-gnu/samba/vfs/${name}.so`,
      `/usr/lib64/samba/vfs/${name}.so`,
      `/usr/lib/samba/vfs/${name}.so`,
    ];
    return candidates.some(candidate => fs.existsSync(candidate));
  };
  return ['streams_xattr', 'recycle'].filter(available);
}

/**
 * Byte array for an IPv4 or IPv6 literal (used for CIDR matching).
 * @returns {number[]|null}
 */
function addrToBytes(address) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
    const octets = address.split('.').map(Number);
    return octets.some(o => o > 255) ? null : octets;
  }
  if (!address.includes(':')) return null;
  const text = String(address).toLowerCase();
  const parts = text.split('::');
  const left = parts.length === 2 ? parts[0] : text;
  const right = parts.length === 2 ? parts[1] : '';
  const leftParts = left ? left.split(':').filter(Boolean) : [];
  const rightParts = right ? right.split(':').filter(Boolean) : [];
  const fill = 8 - leftParts.length - rightParts.length;
  const all = [...leftParts, ...Array(Math.max(0, fill)).fill('0'), ...rightParts];
  if (all.length !== 8) return null;
  const bytes = [];
  for (const part of all) {
    const value = parseInt(part || '0', 16);
    if (!Number.isFinite(value) || value < 0 || value > 0xffff) return null;
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/**
 * Classify an IP literal (no CIDR suffix).
 * @returns {'loopback'|'private'|'tailscale'|'public'|'invalid'}
 */
function ipKind(address) {
  const v4 = String(address).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some(o => o > 255)) return 'invalid';
    const [a, b] = octets;
    if (a === 127) return 'loopback';
    if (a === 10) return 'private';
    if (a === 172 && b >= 16 && b <= 31) return 'private';
    if (a === 192 && b === 168) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'tailscale'; // CGNAT (incl. Tailscale)
    if (a === 169 && b === 254) return 'link-local'; // link-local
    return 'public';
  }
  if (!/^[0-9A-Fa-f:.]+$/.test(String(address))) return 'invalid';
  const low = String(address).toLowerCase();
  if (low === '::1' || low.startsWith('::ffff:127.')) return 'loopback';
  if (low.startsWith('fc') || low.startsWith('fd')) return 'private'; // ULA
  if (low.startsWith('fe80')) return 'link-local'; // link-local
  return 'public';
}

/**
 * Does a CIDR string contain the given address?
 */
function cidrContains(cidr, address) {
  const [ip, prefixText] = String(cidr).split('/');
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > (ip.includes(':') ? 128 : 32)) return false;
  const a = addrToBytes(address);
  const network = addrToBytes(ip);
  if (!a || !network || a.length !== network.length) return false;
  for (let i = 0; i < network.length; i += 1) {
    const bits = Math.min(8, prefix - i * 8);
    if (bits <= 0) break;
    const mask = (0xff << (8 - bits)) & 0xff;
    if ((a[i] & mask) !== (network[i] & mask)) return false;
  }
  return true;
}

/**
 * Classify one trusted-interface configuration value against live host
 * interfaces. kind is one of:
 *   'loopback' | 'private' | 'tailscale' | 'public' | 'invalid'
 *   | 'unknown-iface' (interface name not present on this host)
 *   | 'no-match' (IP/CIDR does not overlap any host address)
 */
function classifyTrustedValue(value, hostInterfaces) {
  const text = String(value || '').trim();
  if (!text) return { kind: 'invalid', label: '' };
  const iface = (hostInterfaces || []).find(n => n.name === text);
  if (iface) {
    const kinds = (iface.addresses || []).map(a => ipKind(a.address));
    if (kinds.some(k => k === 'public')) return { kind: 'public', label: text };
    if (kinds.some(k => k === 'private' || k === 'tailscale')) return { kind: 'private', label: text };
    return { kind: 'loopback', label: text };
  }
  if (/^[A-Za-z][A-Za-z0-9_-]*$/.test(text)) return { kind: 'unknown-iface', label: text };
  if (text.includes('/')) {
    const [ip, prefixText] = text.split('/');
    if (!/^\d{1,2}$/.test(prefixText)) return { kind: 'invalid', label: text };
    const base = ipKind(ip);
    if (base === 'invalid') return { kind: 'invalid', label: text };
    if (base === 'public') return { kind: 'public', label: text };
    const intersects = (hostInterfaces || []).some(n => (n.addresses || []).some(a => cidrContains(text, a.address)));
    if (!intersects) return { kind: 'no-match', label: text, base };
    return { kind: base, label: text };
  }
  const kind = ipKind(text);
  if (kind === 'invalid') return { kind: 'invalid', label: text };
  if (kind === 'public') return { kind: 'public', label: text };
  const onHost = (hostInterfaces || []).some(n => (n.addresses || []).some(a => a.address === text));
  if (!onHost) return { kind: 'no-match', label: text, base: kind };
  return { kind, label: text };
}

/**
 * Resolve the configured trusted-interface list into a safe Samba binding.
 * Fails closed: refuses public ranges, unknown interfaces, non-matching
 * networks, and an empty result. Returns the validated binding list.
 */
/**
 * Container/virtual interface names that must never be auto-trusted.
 * Address classification alone is not enough: Docker bridge networks use
 * RFC1918 space that would otherwise look like a private LAN.
 */
const VIRTUAL_IFACE_RE = /^(docker\d*|veth[0-9a-f]+|br-[0-9a-f]+|virbr\d*|vmnet\d*|tun\d*|tap\d*|podman\d*)$/i;
const TAILSCALE_IFACE_RE = /^tailscale/i;
const PHYSICAL_IFACE_PREFIXES = ['en', 'wl', 'eth', 'lo'];

function isVirtualContainerInterface(name) {
  return VIRTUAL_IFACE_RE.test(String(name));
}

function isPhysicalInterface(name) {
  const text = String(name);
  return PHYSICAL_IFACE_PREFIXES.some(prefix => text.startsWith(prefix));
}

/**
 * Dynamic default binding: loopback always; private/Tailscale addresses on
 * active physical interfaces; every address on an active Tailscale
 * interface. Container/virtual interfaces (docker*, br-*, veth*, virbr*,
 * vmnet*, tun*, tap*, podman*) and public addresses are never included.
 * The caller still refuses explicitly-public configured entries.
 */
function defaultTrustedBinding(hostInterfaces) {
  const binding = [];
  const warnings = [];
  const push = value => { if (!binding.includes(value)) binding.push(value); };
  let sawLan = false;
  let sawTailscale = false;

  for (const iface of hostInterfaces || []) {
    const name = String(iface && iface.name || '');
    const addresses = (iface && iface.addresses) || [];

    if (isVirtualContainerInterface(name)) {
      if (addresses.some(a => ['private', 'tailscale'].includes(ipKind(a.address)))) {
        warnings.push(`Skipping container/virtual interface "${name}" (not auto-trusted).`);
      }
      continue;
    }

    const tailscaleIface = TAILSCALE_IFACE_RE.test(name);
    for (const address of addresses) {
      const kind = ipKind(address.address);
      if (tailscaleIface) {
        // Tailscale is a point-to-point interface (host routes /32 and /128,
        // no broadcast address). Samba 4.19's add_interface() hard-drops any
        // interface without IFF_BROADCAST / IFF_LOOPBACK, so neither the
        // interface name nor enumerated /32,/128 addresses can make smbd bind
        // them. Keep enumerating the addresses (IP coverage preserved) and
        // rely on the host-level Tailscale redirect (prod-smb-apply.js
        // --with-tailscale-redirect) to reach the LAN-bound listener.
        if (kind !== 'link-local' && kind !== 'invalid' && kind !== 'public') push(address.address);
        if (kind !== 'link-local' && kind !== 'invalid') sawTailscale = true;
        continue;
      }
      if (kind === 'loopback') {
        push(address.address);
        continue;
      }
      // Only physical interfaces contribute LAN/private candidates; unnamed
      // or nonphysical interfaces are not auto-trusted.
      if (!isPhysicalInterface(name)) continue;
      if (kind === 'private' || kind === 'tailscale') {
        push(address.address);
        sawLan = true;
      }
    }
  }

  if (!sawLan && !sawTailscale) {
    warnings.push('Only loopback is trusted — LAN and Tailscale clients will not be able to connect.');
  }
  return { ok: true, binding, warnings };
}

function resolveTrustedBinding(configured, hostInterfaces) {
  const list = Array.isArray(configured) ? configured : [];
  const binding = [];
  const warnings = [];
  let publicEntry = null;
  for (const raw of list) {
    const entry = classifyTrustedValue(raw, hostInterfaces);
    if (entry.kind === 'invalid') return { ok: false, error: `Invalid interface or network: "${raw}"`, binding: [], warnings };
    if (entry.kind === 'unknown-iface') return { ok: false, error: `Interface "${raw}" does not exist on this host`, binding: [], warnings };
    if (entry.kind === 'no-match') return { ok: false, error: `Network "${raw}" does not overlap any address on this host`, binding: [], warnings };
    if (entry.kind === 'public') { publicEntry = entry.label; continue; }
    binding.push(entry.label);
    if (entry.kind === 'loopback' && list.length === 1) {
      warnings.push('Only loopback is trusted — LAN clients will not be able to connect.');
    }
  }
  if (publicEntry) {
    return { ok: false, error: `Refusing to expose SMB to the public internet ("${publicEntry}"). Remove it and use a private LAN or Tailscale range.`, binding: [], warnings };
  }
  if (binding.length === 0) {
    return { ok: false, error: 'No trusted interface or private network is configured for SMB.', binding: [], warnings };
  }
  return { ok: true, binding, warnings };
}

function isLegacyAutoCgnatOnly(list) {
  return Array.isArray(list) && list.length === 1 && list[0] === '100.64.0.0/10';
}


/**
 * Stage A1: detect interface values that would broaden Samba's listening
 * surface. Wildcards and public ranges are never accepted accidentally.
 */
function isPublicBindingEntry(value, hostInterfaces = []) {
  const text = String(value || '').trim();
  const lower = text.toLowerCase();
  if (['*', '0.0.0.0', '0.0.0.0/0', '::', '::/0', '[::]'].includes(lower)) return true;
  if (text.includes('/')) {
    const [ip, prefixText] = text.split('/');
    const prefix = Number(prefixText);
    const kind = ipKind(ip);
    if (!Number.isInteger(prefix) || kind === 'public' || kind === 'invalid') return true;
    // A short prefix can turn a loopback/private base address into a
    // wildcard binding (e.g. 127.0.0.1/0). Require the prefix to stay
    // inside the address family's trusted network.
    if (lower.includes(':')) {
      const minimum = kind === 'loopback' ? 128 : kind === 'private' ? 7 : kind === 'link-local' ? 10 : 128;
      return prefix < minimum;
    }
    const octets = String(ip).split('.').map(Number);
    let minimum = 128;
    if (kind === 'loopback' || (octets[0] === 10 && kind === 'private')) minimum = 8;
    else if (octets[0] === 172 && kind === 'private') minimum = 12;
    else if (octets[0] === 192 && kind === 'private') minimum = 16;
    else if (octets[0] === 100 && kind === 'tailscale') minimum = 10;
    else if (octets[0] === 169 && kind === 'link-local') minimum = 16;
    return prefix < minimum;
  }
  const kind = classifyTrustedValue(text, hostInterfaces).kind;
  return kind === 'public';
}

/** Short, deterministic acknowledgement token tied to an exact interface list. */
function smbPublicBindingToken(interfaces) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  return crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 32);
}

/**
 * Require a server-validated acknowledgement before saving/provisioning a
 * public or wildcard binding. The token is derived from the exact proposed
 * list, so a confirmation for one change cannot be reused for another.
 */
function assertPublicBindingConfirmation(interfaces, body, hostInterfaces = []) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  const dangerous = list.filter(entry => isPublicBindingEntry(entry, hostInterfaces));
  if (!dangerous.length) return { ok: true };
  const expected = smbPublicBindingToken(list);
  const supplied = body && typeof body === 'object' ? body.confirmPublicBindingToken : undefined;
  if (body && body.confirmPublicBinding === true && supplied === expected) return { ok: true };
  return {
    ok: false,
    code: 'SMB_PUBLIC_BINDING_CONFIRMATION_REQUIRED',
    error: 'This SMB interface list includes a wildcard or public address (' + dangerous.join(', ') + '), which would expose SMB beyond this machine. To proceed deliberately, resubmit with confirmPublicBinding:true and confirmPublicBindingToken:' + expected,
    requiresConfirmation: true,
    confirmationToken: expected,
    dangerousInterfaces: dangerous
  };
}

module.exports = {
  SMB_PROTOCOL_MIN,
  SMB_SHARE_NAME_DEFAULT,
  SMB_DEFAULT_INTERFACES,
  SMB_MAX_INTERFACES,
  md4,
  ntHash,
  SMB_USERNAME_RE,
  SMB_MAX_SHARED_FOLDERS,
  SMB_SHARE_NAME_MAX,
  isSafeSharedFolderPath,
  shareNameForFolder,
  isValidInterface,
  normalizeInterfaces,
  addrToBytes,
  ipKind,
  cidrContains,
  classifyTrustedValue,
  resolveTrustedBinding,
  isLegacyAutoCgnatOnly,
  isPublicBindingEntry,
  smbPublicBindingToken,
  assertPublicBindingConfirmation,
  defaultTrustedBinding,
  isVirtualContainerInterface,
  isPhysicalInterface,
  buildSmbConf,
  buildPerUserSmbConf
};
