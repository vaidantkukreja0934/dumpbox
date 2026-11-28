'use strict';

/*
 * Resolve the Unix account Samba should force for DumpBox shares.
 *
 * The SMB share maps to a DumpBox account (users row) and its private
 * storage subtree (storage/active/u<id>). The fragment then forces file
 * access to a real Unix account. That account must NEVER be derived from
 * the effective UID of the process that generates the fragment: under
 * `pkexec` the generator runs as root, and deriving the identity from
 * process.getuid() would silently force shares to root.
 *
 * Resolution rule (fail closed, in order):
 *   1. explicit override (CLI/env) if provided,
 *   2. the configured DumpBox SMB username (exact match first),
 *   3. the lowercased configured username.
 *
 * The resolved account must exist in /etc/passwd, must not be uid 0, and
 * must own the configured account's storage subtree. Any mismatch aborts.
 */

const fs = require('node:fs');
const path = require('node:path');

function parsePasswd(text) {
  const accounts = new Map();
  for (const line of String(text).split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(':');
    if (parts.length < 7) continue;
    const uid = Number(parts[2]);
    const gid = Number(parts[3]);
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) continue;
    accounts.set(parts[0], { username: parts[0], uid, gid, home: parts[5], shell: parts[6] });
  }
  return accounts;
}

function readPasswd(passwdPath) {
  const text = fs.readFileSync(passwdPath, 'utf8');
  return parsePasswd(text);
}

function defaultOwnerOf(targetPath) {
  const st = fs.statSync(targetPath);
  return { uid: st.uid, gid: st.gid };
}

/**
 * @param {object} options
 * @param {string} options.configuredUsername DumpBox SMB username
 * @param {number} options.userId            DumpBox user row id
 * @param {string} options.activeRoot        storage/active absolute path
 * @param {string} [options.passwdPath]      defaults to /etc/passwd
 * @param {(p:string)=>{uid:number,gid:number}} [options.ownerOf]
 * @param {string} [options.override]        explicit run-user override
 * @returns {{ok:true, username:string, uid:number, gid:number, storageOwner:{uid:number,gid:number}, used:'override'|'exact'|'lower'}}
 *          | {ok:false, error:string}
 */
function resolveSambaRunAccount(options) {
  const configuredUsername = String(options.configuredUsername || '').trim();
  const userId = Number(options.userId);
  const activeRoot = String(options.activeRoot || '');
  const ownerOf = typeof options.ownerOf === 'function' ? options.ownerOf : defaultOwnerOf;
  const passwdPath = options.passwdPath || '/etc/passwd';

  if (!configuredUsername) return { ok: false, error: 'No SMB user is configured — cannot resolve the forced Unix account.' };
  if (!Number.isInteger(userId) || userId < 1) return { ok: false, error: `Invalid DumpBox user id for SMB user "${configuredUsername}".` };
  if (!activeRoot || !path.isAbsolute(activeRoot)) return { ok: false, error: 'Storage root must be an absolute path.' };

  let accounts;
  try {
    accounts = readPasswd(passwdPath);
  } catch (error) {
    return { ok: false, error: `Could not read passwd file (${passwdPath}): ${error.message}` };
  }

  const candidates = [];
  const pushCandidate = value => {
    const name = String(value || '').trim();
    if (name && !candidates.includes(name)) candidates.push(name);
  };
  const override = String(options.override || '').trim();
  if (override) pushCandidate(override);
  pushCandidate(configuredUsername);
  pushCandidate(configuredUsername.toLowerCase());

  let match = null;
  let used = null;
  for (const candidate of candidates) {
    if (accounts.has(candidate)) {
      match = accounts.get(candidate);
      used = candidate === override ? 'override' : (candidate === configuredUsername ? 'exact' : 'lower');
      break;
    }
  }
  if (!match) {
    return { ok: false, error: `No Unix account exists for SMB user "${configuredUsername}" (looked for: ${candidates.join(', ')}) — configure an explicit run-user mapping.` };
  }
  if (match.uid === 0) {
    return { ok: false, error: `Refusing to force SMB shares to root (account "${match.username}").` };
  }

  const subtreePath = path.join(activeRoot, `u${userId}`);
  let storageOwner;
  try {
    storageOwner = ownerOf(subtreePath);
  } catch (error) {
    return { ok: false, error: `Storage subtree ${subtreePath} is not accessible for ownership validation: ${error.message}` };
  }
  if (!Number.isInteger(storageOwner.uid) || !Number.isInteger(storageOwner.gid)) {
    return { ok: false, error: `Storage subtree ${subtreePath} has no valid ownership metadata.` };
  }
  if (storageOwner.uid !== match.uid || storageOwner.gid !== match.gid) {
    return {
      ok: false,
      error: `Ownership mismatch: Unix account "${match.username}" is ${match.uid}:${match.gid} but ${subtreePath} is owned by ${storageOwner.uid}:${storageOwner.gid}.`,
    };
  }

  return { ok: true, username: match.username, uid: match.uid, gid: match.gid, storageOwner, used };
}

module.exports = { parsePasswd, readPasswd, resolveSambaRunAccount };
