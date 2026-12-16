'use strict';

/*
 * DumpBox WebDAV adapter.
 *
 * Mounted by server.js at /webdav.
 * Uses the existing SQLite file/folder records and storage paths.
 * Does not expose arbitrary filesystem paths.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const { Router } = require('express');

function createWebDAV(dbModule, storageModule, { maxUploadBytes = 20 * 1024 * 1024 * 1024, audit = null, throttle = null, lockTokenKey = '', publicPrefix = '', renameSync = fs.renameSync, onMutation = null, onPermanentDelete = null, onTrashStart = null, onTrashed = null } = {}) {
  const db = dbModule.db;
  const { ACTIVE, TRASH } = storageModule;
  const { createManagedFileStore } = require('./managed-file-store');
  const { sendManagedFile, activeContentCspForMime, weakEtagForStat } = require('./managed-file-http');
  const { createFileLifecycle } = require('./file-lifecycle');
  const { ensurePhysicalFolderTree, pruneEmptyMirrorDirs, removePhysicalFolderTree } = require('./storage-ownership');
  const vr = require('./virtual-roots');
  const { assertUserQuota, reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation } = require('./quota');
  const { inferFileMimeSync } = require('./mime-infer');
  const managedFiles = createManagedFileStore({ activeRoot: ACTIVE, trashRoot: TRASH });
  // Same SMB-view hooks as server.js/files.js: without tombstones on trash,
  // the smb-view reconciler adopts the leftover view hardlink as a new file.
  const fileLifecycle = createFileLifecycle({ db, managedFiles, activeRoot: ACTIVE, trashRoot: TRASH, audit, dumpFolder: dbModule.DUMP_FOLDER, onMutation, onPermanentDelete, onTrashStart, onTrashed });
  if (typeof lockTokenKey !== 'string' || lockTokenKey.length < 32) {
    throw new Error('DumpBox WebDAV: stable lock-token encryption key is unavailable');
  }
  const lockEncryptionKey = Buffer.from(crypto.hkdfSync(
    'sha256', Buffer.from(lockTokenKey, 'utf8'), Buffer.from('dumpbox-webdav-locks-v1'),
    Buffer.from('encrypted-lock-token', 'utf8'), 32
  ));

  function encryptLockToken(token, userId, tokenHash) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', lockEncryptionKey, iv);
    cipher.setAAD(Buffer.from(`${userId}\0${tokenHash}`, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return `v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  function decryptLockToken(value, userId, tokenHash) {
    try {
      const match = /^v1:([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22}):([A-Za-z0-9_-]+)$/.exec(String(value || ''));
      if (!match) throw new Error('Invalid lock ciphertext');
      const decipher = crypto.createDecipheriv('aes-256-gcm', lockEncryptionKey, Buffer.from(match[1], 'base64url'));
      decipher.setAAD(Buffer.from(`${userId}\0${tokenHash}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(match[2], 'base64url'));
      const token = Buffer.concat([decipher.update(Buffer.from(match[3], 'base64url')), decipher.final()]).toString('utf8');
      if (!/^opaquelocktoken:[A-Za-z0-9._:-]{16,200}$/.test(token) || lockTokenHash(token) !== tokenHash) {
        throw new Error('Invalid lock token');
      }
      return token;
    } catch {
      throw Object.assign(new Error('Stored WebDAV lock token is unavailable; verify the stable session secret and lock data.'), {
        status: 503, code: 'WEBDAV_LOCK_TOKEN_UNAVAILABLE'
      });
    }
  }

  function unlinkIfSame(filePath,expected){
    if(!expected)return;
    try{
      const current=fs.lstatSync(filePath);
      if(current.dev===expected.dev&&current.ino===expected.ino)fs.unlinkSync(filePath);
    }catch(error){if(error.code!=='ENOENT')throw error}
  }

  function claimFileNoReplace(source,destination){
    fs.linkSync(source,destination);
    const linked=fs.lstatSync(destination);
    try{fs.unlinkSync(source)}
    catch(error){
      try{unlinkIfSame(destination,linked)}catch(rollbackError){error.rollbackError=rollbackError}
      throw error;
    }
    return linked;
  }

  if (!db || !ACTIVE || !TRASH) {
    throw new Error('DumpBox WebDAV: database or storage module unavailable');
  }

  function createCredential(username, label = 'WebDAV device', { onCreated } = {}) {
    const user = db.prepare(
      'SELECT id, enabled FROM users WHERE username = ?'
    ).get(username);

    if (!user || !user.enabled) {
      throw new Error('Enabled DumpBox user not found');
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const insert = db.prepare(`
      INSERT INTO webdav_credentials
        (user_id, label, token_hash, created_at)
      VALUES (?, ?, ?, ?)
    `);
    const create = db.transaction(() => {
      const result = insert.run(user.id, String(label).slice(0, 100), tokenHash, new Date().toISOString());
      onCreated?.(Number(result.lastInsertRowid));
    });
    create.immediate();

    // Return the secret once. Only its hash is stored.
    return token;
  }

  function listCredentials(username) {
    const user = db.prepare(
      'SELECT id FROM users WHERE username = ?'
    ).get(username);

    if (!user) return [];

    return db.prepare(`
      SELECT id, label, created_at, revoked_at
      FROM webdav_credentials
      WHERE user_id = ?
      ORDER BY id DESC
    `).all(user.id);
  }

  function revokeCredential(id, username, { onRevoked } = {}) {
    const user = db.prepare(
      'SELECT id FROM users WHERE username = ?'
    ).get(username);

    if (!user) return false;

    const revoke = db.transaction(() => {
      const changed = db.prepare(`
        UPDATE webdav_credentials SET revoked_at = ?
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL
      `).run(new Date().toISOString(), id, user.id).changes === 1;
      if (changed) onRevoked?.();
      return changed;
    });
    return revoke.immediate();
  }

  function authenticate(req) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) return null;

    let decoded;
    try {
      decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    } catch {
      return null;
    }

    const separator = decoded.indexOf(':');
    if (separator < 1) return null;

    const username = decoded.slice(0, separator);
    const token = decoded.slice(separator + 1);
    if (!token) return null;

    const user = db.prepare(
      'SELECT id, enabled FROM users WHERE username = ?'
    ).get(username);

    if (!user || !user.enabled) return null;

    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const credential = db.prepare(`
      SELECT id FROM webdav_credentials
      WHERE user_id = ? AND token_hash = ? AND revoked_at IS NULL
    `).get(user.id, hash);

    return credential ? { userId: user.id, credentialId: credential.id } : null;
  }

  function folderPathFromRequest(req) {
    let pathname = req.path || '/';
    if (pathname === '/') return '';

    const parts = pathname.split('/').filter(Boolean).map((part) => {
      let value;
      try {
        value = decodeURIComponent(part);
      } catch {
        throw Object.assign(new Error('Invalid URL encoding'), { status: 400 });
      }

      if (
        !value || value === '.' || value === '..' ||
        value.includes('/') || value.includes('\\') ||
        /[\x00-\x1f\x7f]/.test(value) || value.length > 255
      ) {
        throw Object.assign(new Error('Invalid path component'), { status: 400 });
      }

      return value;
    });

    return dbModule.cleanFolderPath(parts.join('/'));
  }

  // MOVE/COPY Destination URLs are public URLs. Behind a reverse proxy the
  // path can be /dumpbox/webdav/... rather than /webdav/..., so resolve from
  // the WebDAV mount marker instead of assuming it is the first path segment.
  function destinationPathFromUrl(destinationUrl) {
    const pathname = destinationUrl.pathname;
    const marker = '/webdav/';
    const markerAt = pathname.indexOf(marker);
    const rawPath = markerAt >= 0
      ? pathname.slice(markerAt + marker.length)
      : (pathname === '/webdav' || pathname.endsWith('/webdav')
        ? '' : pathname.replace(/^\/+/, ''));
    return vr.toLogical(dbModule.cleanFolderPath(
      rawPath.split('/').filter(Boolean).map(decodeURIComponent).join('/')
    ));
  }

  function findFolder(folder, userId) {
    if (folder === '' || folder === dbModule.DUMP_FOLDER) {
      return true;
    }
    return dbModule.folderExistsForUser(folder, userId);
  }

  function fileAt(folder, name, userId) {
    return db.prepare(`
      SELECT * FROM files
      WHERE folder = ? AND original_name = ? AND user_id = ? AND trashed_at IS NULL
      LIMIT 1
    `).get(folder, name, userId);
  }

  // PROPFIND validators must match GET: physical size/mtime, not the DB row's
  // created_at (adoption/restore/overwrite make those diverge, and clients
  // send the PROPFIND values back as If-Range/IMS on the first read).
  function davFileValidators(row) {
    try {
      const st = fs.statSync(managedFiles.ownerPath(row, 'active'));
      if (!st.isFile()) return null;
      return { size: st.size, modified: st.mtime.toISOString(), etag: weakEtagForStat(st.size, st.mtimeMs) };
    } catch { return null; }
  }

  function markAudit(req, action, targetType, targetId = null, append = false) {
    if (append) {
      if (!Array.isArray(req.webdavAuditEvents)) req.webdavAuditEvents = [];
      req.webdavAuditEvents.push({ action, targetType, targetId: targetId == null ? null : String(targetId) });
      return;
    }
    req.webdavAudit = { action, targetType, targetId: targetId == null ? null : String(targetId) };
  }

  function recordMutationAudit(req, action, targetType, targetId = null) {
    if (typeof audit?.record !== 'function') {
      throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    }
    try {
      audit.record(req, { action, actorUserId: req.webdavAuth?.userId,
        targetType, targetId: targetId == null ? null : String(targetId), result: 'success' });
      req.webdavAuditHandled = true;
    } catch (cause) {
      throw Object.assign(new Error('Security audit service is unavailable', { cause }), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    }
  }

  function children(folder, userId, includeVirtualRoots = false) {
    // `folder` is the legacy logical path; `includeVirtualRoots` is true only
    // for the public collection root (''), never for the FILES virtual root.
    let folderRows;
    if (folder) {
      const prefix = folder + '/';
      folderRows = db.prepare(
        'SELECT name, path, created_at FROM folders WHERE user_id = ? AND substr(path, 1, ?) = ?'
      ).all(userId, prefix.length, prefix).filter((row) => !row.path.slice(prefix.length).includes('/'));
    } else {
      folderRows = db.prepare(
        "SELECT name, path, created_at FROM folders WHERE user_id = ? AND instr(path, '/') = 0"
      ).all(userId);
    }

    // A collection contains exactly the files stored in that logical folder.
    // The old DUMP-files-at-root clause leaked @dump files into the FILES
    // root; virtual roots must stay disjoint.
    // The public collection root contains only the two virtual roots; files
    // stored with a blank logical folder belong to FILES, not to the root.
    const fileRows = includeVirtualRoots ? [] : db.prepare(`
      SELECT id, user_id, folder, storage_root, stored_name, original_name AS name, size, mime, created_at
      FROM files
      WHERE folder = ? AND user_id = ? AND trashed_at IS NULL
      ORDER BY original_name COLLATE NOCASE
    `).all(folder, userId);

    // The @dump root row is replaced by the virtual DUMP entry at the public
    // root. Its children (@dump/...) are real folders and stay visible when
    // browsing inside DUMP. Expose public virtual names everywhere.
    const mapped = (includeVirtualRoots ? [] : folderRows)
      .filter(row => row.path !== dbModule.DUMP_FOLDER)
      .map(row => {
        const publicPath = vr.fromLogical(row.path);
        return {
          ...row,
          name: row.path ? publicPath.split('/').pop() : row.name,
          path: publicPath,
          lockPath: row.path
        };
      });
    if (includeVirtualRoots) mapped.unshift(...vr.virtualRootRows().map(row => ({
      ...row,
      lockPath: row.path === vr.VIRTUAL_DUMP ? dbModule.DUMP_FOLDER : ''
    })));

    return { folders: mapped, files: fileRows };
  }

  function fileHasActiveShares(fileId, userId, now) {
    if (db.prepare(`SELECT 1 FROM shares s JOIN files f ON f.id=s.file_id
      WHERE f.id=? AND f.user_id=? AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at>?) LIMIT 1`).get(fileId, userId, now)) return true;
    return !!db.prepare(`SELECT 1 FROM share_bundles b JOIN share_bundle_items i ON i.bundle_id=b.id
      WHERE i.file_id=? AND b.revoked_at IS NULL AND (b.expires_at IS NULL OR b.expires_at>?) LIMIT 1`)
      .get(fileId, now);
  }

  function stageCollectionReplacement(destinationPath, destinationParent, destinationName, userId, req, tokens) {
    if (typeof audit?.record !== 'function') {
      throw Object.assign(new Error('Security audit service is unavailable'), { status: 503 });
    }
    const prefix = `${dbModule.escapeLike(destinationPath)}/%`;
    const folders = db.prepare(`SELECT id,path,name FROM folders WHERE user_id=?
      AND (path=? OR path LIKE ? ESCAPE '\\') ORDER BY LENGTH(path),path`)
      .all(userId, destinationPath, prefix);
    if (folders.length && !folders.some(item => item.path === destinationPath)) {
      throw Object.assign(new Error('Destination collection tree is inconsistent'), { status: 409 });
    }
    const files = db.prepare(`SELECT id,user_id,stored_name,folder,original_name,size,mime,trashed_at FROM files
      WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
      .all(userId, destinationPath, prefix);
    const destinationFile = fileAt(destinationParent, destinationName, userId);
    if (destinationFile && !files.some(item => item.id === destinationFile.id)) {
      const destinationSnapshot = db.prepare(`SELECT id,user_id,stored_name,folder,original_name,size,mime,trashed_at
        FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL`).get(destinationFile.id, userId);
      if (!destinationSnapshot) throw Object.assign(new Error('Overwrite destination changed during inspection'), { status: 409 });
      files.push(destinationSnapshot);
      files.sort((left, right) => left.id - right.id);
    }
    if (!folders.length && !destinationFile) {
      throw Object.assign(new Error('Overwrite destination no longer exists'), { status: 409 });
    }
    const lockPaths = db.prepare(`SELECT root_path FROM webdav_locks WHERE user_id=? AND expires_at>?
      AND (root_path=? OR root_path LIKE ? ESCAPE '\\')`)
      .all(userId, Date.now(), destinationPath, prefix).map(item => item.root_path);
    const paths = [
      ...folders.map(item => item.path),
      ...files.map(item => `${item.folder ? item.folder + '/' : ''}${item.original_name}`),
      ...lockPaths
    ];
    assertUnlocked(userId, paths, tokens);
    const now = new Date().toISOString();
    if (folders.length && collectionHasActiveShares(destinationPath, userId, now)) {
      throw Object.assign(new Error('Destination collection has active share links'), { status: 409 });
    }
    if (destinationFile && fileHasActiveShares(destinationFile.id, userId, now)) {
      throw Object.assign(new Error('Destination file has active share links'), { status: 409 });
    }
    const movedToTrash = [];
    try {
      for (const item of files) {
        if (item.trashed_at !== null) continue;
        const result = fileLifecycle.trashOne(item.id, userId, { req });
        if (!result || result.missing) throw Object.assign(new Error('A destination file changed during overwrite'), { status: 409 });
        movedToTrash.push(item.id);
      }
      return { destinationPath, destinationParent, destinationName, userId, folders, files, movedToTrash };
    } catch (error) {
      restoreCollectionReplacement({ userId, movedToTrash }, req, error);
      throw error;
    }
  }

  function restoreCollectionReplacement(replacement, req, originalError = null) {
    if (!replacement?.movedToTrash?.length) return;
    for (const fileId of replacement.movedToTrash.slice().reverse()) {
      try {
        const restored = fileLifecycle.restoreOne(fileId, replacement.userId, { req, quotaExempt: true });
        if (!restored || restored.missing) throw new Error('Overwritten collection file could not be restored');
      } catch (error) {
        if (originalError) originalError.rollbackError = originalError.rollbackError || error;
        console.error('[DumpBox WebDAV] Collection overwrite rollback left a file in Trash:', fileId, error.message);
      }
    }
    replacement.movedToTrash.length = 0;
  }

  function removeReplacedCollection(replacement, tokens) {
    const { destinationPath, destinationParent, destinationName, userId, folders, files } = replacement;
    const prefix = `${dbModule.escapeLike(destinationPath)}/%`;
    const currentFolders = db.prepare(`SELECT id,path,name FROM folders WHERE user_id=?
      AND (path=? OR path LIKE ? ESCAPE '\\') ORDER BY LENGTH(path),path`)
      .all(userId, destinationPath, prefix);
    if (JSON.stringify(currentFolders) !== JSON.stringify(folders)) {
      throw Object.assign(new Error('Overwrite collection changed during operation'), { status: 409 });
    }
    const rootFile = files.find(item => item.folder === destinationParent && item.original_name === destinationName);
    const currentFiles = db.prepare(`SELECT id,user_id,stored_name,folder,original_name,size,mime,trashed_at
      FROM files WHERE user_id=? AND
        ((folder=? OR folder LIKE ? ESCAPE '\\') OR id=?) ORDER BY id`)
      .all(userId, destinationPath, prefix, rootFile?.id ?? -1);
    if (currentFiles.length !== files.length || currentFiles.some((current, index) => {
      const expected = files[index];
      return current.id !== expected.id || current.user_id !== expected.user_id ||
        current.stored_name !== expected.stored_name || current.folder !== expected.folder ||
        current.original_name !== expected.original_name || Number(current.size) !== Number(expected.size) ||
        current.mime !== expected.mime ||
        (expected.trashed_at === null
          ? current.trashed_at === null || replacement.movedToTrash.includes(current.id)
          : current.trashed_at !== expected.trashed_at);
    })) throw Object.assign(new Error('Overwrite files changed during operation'), { status: 409 });
    if (db.prepare(`SELECT 1 FROM files WHERE user_id=? AND trashed_at IS NULL
      AND (folder=? OR folder LIKE ? ESCAPE '\\') LIMIT 1`).get(userId, destinationPath, prefix)) {
      throw Object.assign(new Error('A new destination file appeared during overwrite'), { status: 409 });
    }
    if (folders.length && collectionHasActiveShares(destinationPath, userId, new Date().toISOString())) {
      throw Object.assign(new Error('Destination collection acquired an active share'), { status: 409 });
    }
    if (rootFile && fileHasActiveShares(rootFile.id, userId, new Date().toISOString())) {
      throw Object.assign(new Error('Destination file acquired an active share'), { status: 409 });
    }
    const lockPaths = db.prepare(`SELECT root_path FROM webdav_locks WHERE user_id=? AND expires_at>?
      AND (root_path=? OR root_path LIKE ? ESCAPE '\\')`)
      .all(userId, Date.now(), destinationPath, prefix).map(item => item.root_path);
    assertUnlocked(userId, [
      ...folders.map(item => item.path),
      ...files.map(item => `${item.folder ? item.folder + '/' : ''}${item.original_name}`),
      ...lockPaths
    ], tokens);

    if (folders.length) {
      const affectedBundles = db.prepare(`SELECT DISTINCT bundle_id FROM share_bundle_items
        WHERE folder_id IN (SELECT id FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\'))`)
        .all(userId, destinationPath, prefix);
      db.prepare(`DELETE FROM folder_shares WHERE folder_id IN
        (SELECT id FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\'))`)
        .run(userId, destinationPath, prefix);
      db.prepare(`DELETE FROM share_bundle_items WHERE folder_id IN
        (SELECT id FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\'))`)
        .run(userId, destinationPath, prefix);
      db.prepare(`DELETE FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')`)
        .run(userId, destinationPath, prefix);
      for (const { bundle_id: bundleId } of affectedBundles) {
        if (!db.prepare('SELECT 1 FROM share_bundle_items WHERE bundle_id=? LIMIT 1').get(bundleId)) {
          db.prepare('DELETE FROM share_bundles WHERE id=?').run(bundleId);
        }
      }
    }
    db.prepare(`DELETE FROM webdav_locks WHERE user_id=? AND (root_path=? OR root_path LIKE ? ESCAPE '\\')`)
      .run(userId, destinationPath, prefix);
  }

  // A filesystem move failure must abort the whole MOVE, not be logged and
  // reported as success. Callers compensate the committed DB paths on failure.
  function mirrorFolderRename(sourcePath, destinationPath, userId) {
    const { logicalToSubtreeDir } = require('./storage-ownership');
    const from = path.join(ACTIVE, 'u' + userId, logicalToSubtreeDir(sourcePath));
    const to = path.join(ACTIVE, 'u' + userId, logicalToSubtreeDir(destinationPath));
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    renameSync(from, to);
  }

  // Undo the DB half of a file MOVE when the filesystem rename fails.
  function rollbackFileMove(userId, dbFolder, sourcePath, destinationPath, fileId, originalName) {
    db.transaction(() => {
      db.prepare('UPDATE files SET folder=?, original_name=? WHERE id=? AND user_id=?')
        .run(dbFolder, originalName, fileId, userId);
      db.prepare('UPDATE webdav_locks SET root_path=? WHERE user_id=? AND root_path=?')
        .run(sourcePath, userId, destinationPath);
      db.prepare('UPDATE webdav_locks SET lock_null=1 WHERE user_id=? AND root_path=?')
        .run(userId, destinationPath);
    }).immediate();
  }

  function rollbackFolderMove(userId, oldPath, newPath, snapshot) {
    db.transaction(() => {
      const moved = db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?').get(userId, newPath);
      if (!moved) throw new Error('Folder move rollback target is missing');
      const restoreFolder = db.prepare('UPDATE folders SET path=? WHERE id=? AND user_id=?');
      const restoreFile = db.prepare('UPDATE files SET folder=? WHERE id=? AND user_id=?');
      const restoreLock = db.prepare('UPDATE webdav_locks SET root_path=? WHERE id=? AND user_id=?');
      db.prepare('UPDATE folders SET name=? WHERE id=? AND user_id=?')
        .run(snapshot.name, snapshot.sourceId, userId);
      restoreFolder.run(oldPath, snapshot.sourceId, userId);
      for (const child of snapshot.descendants) {
        restoreFolder.run(oldPath + child.path.slice(newPath.length), child.id, userId);
      }
      for (const file of snapshot.files) {
        restoreFile.run(oldPath + file.folder.slice(newPath.length), file.id, userId);
      }
      for (const lock of snapshot.locks) {
        restoreLock.run(oldPath + lock.root_path.slice(newPath.length), lock.id, userId);
      }
    }).immediate();
  }

  function moveFolderTree(sourcePath, destinationPath, userId, tokens = [], replacement = null, req = null, overwriteTarget = null) {
    const source = db.prepare('SELECT id,path FROM folders WHERE user_id=? AND path=?').get(userId, sourcePath);
    if (!source) return false;
    if (sourcePath === destinationPath) return true;
    if (!destinationPath || destinationPath.startsWith(sourcePath + '/')) {
      throw Object.assign(new Error('Invalid WebDAV folder move destination'), { status: 409 });
    }
    const parent = destinationPath.includes('/') ? destinationPath.slice(0, destinationPath.lastIndexOf('/')) : '';
    const name = destinationPath.split('/').pop();
    if (!findFolder(parent, userId)) throw Object.assign(new Error('Destination folder not found'), { status: 409 });
    const snapshot = {
      sourceId: source.id,
      name: db.prepare('SELECT name FROM folders WHERE id=? AND user_id=?').get(source.id, userId)?.name,
      descendants: db.prepare(`SELECT id,path FROM folders WHERE user_id=? AND substr(path,1,length(?)+1)=?||'/' ORDER BY LENGTH(path)`)
        .all(userId, sourcePath, sourcePath),
      files: db.prepare(`SELECT id,folder,original_name FROM files WHERE user_id=?
        AND (folder=? OR substr(folder,1,length(?)+1)=?||'/')`).all(userId, sourcePath, sourcePath, sourcePath),
      locks: db.prepare(`SELECT id,root_path FROM webdav_locks WHERE user_id=?
        AND (root_path=? OR substr(root_path,1,length(?)+1)=?||'/')`).all(userId, sourcePath, sourcePath, sourcePath)
    };
    const transaction = db.transaction(() => {
      const current = db.prepare('SELECT path FROM folders WHERE id=? AND user_id=?').get(source.id, userId);
      if (!current || current.path !== sourcePath) throw Object.assign(new Error('Source folder changed during move'), { status: 409 });
      if (!findFolder(parent, userId)) throw Object.assign(new Error('Destination folder changed during move'), { status: 409 });
      if (replacement) removeReplacedCollection(replacement, tokens);
      if (db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=? AND id<>?').get(userId, destinationPath, source.id) ||
          fileAt(parent, name, userId)) throw Object.assign(new Error('Destination already exists'), { status: 412 });
      const descendants = snapshot.descendants;
      const files = snapshot.files;
      const affectedPaths = [sourcePath, destinationPath, ...descendants.map(item => item.path),
        ...files.map(item => item.folder + '/' + item.original_name)];
      assertUnlocked(userId, affectedPaths, tokens);
      db.prepare('UPDATE folders SET name=?,path=? WHERE id=? AND user_id=?').run(name, destinationPath, source.id, userId);
      for (const child of descendants) db.prepare('UPDATE folders SET path=? WHERE id=? AND user_id=?')
        .run(destinationPath + child.path.slice(sourcePath.length), child.id, userId);
      for (const file of files) db.prepare('UPDATE files SET folder=? WHERE id=? AND user_id=?')
        .run(destinationPath + file.folder.slice(sourcePath.length), file.id, userId);
      const heldLocks = snapshot.locks;
      for (const lock of heldLocks) db.prepare('UPDATE webdav_locks SET root_path=? WHERE id=? AND user_id=?')
        .run(destinationPath + lock.root_path.slice(sourcePath.length), lock.id, userId);
      db.prepare('UPDATE webdav_locks SET lock_null=0 WHERE user_id=? AND root_path=? AND lock_null=1')
        .run(userId, destinationPath);
      recordMutationAudit(req, 'webdav.move', 'folder', source.id);
      if (replacement) recordMutationAudit(req, 'webdav.overwrite', overwriteTarget.type, overwriteTarget.id);
    });
    transaction.immediate();
    try {
      mirrorFolderRename(sourcePath, destinationPath, userId);
    } catch (mirrorError) {
      try { rollbackFolderMove(userId, sourcePath, destinationPath, snapshot); }
      catch (rollbackError) {
        console.error('[DumpBox WebDAV] Folder MOVE rollback failed:', rollbackError.message);
      }
      pruneEmptyMirrorDirs(ACTIVE, userId, destinationPath, { parentOnly: true });
      throw Object.assign(new Error('The folder could not be moved on disk'), { status: 500, code: 'MOVE_FAILED', cause: mirrorError });
    }
    return true;
  }

  function copyFolderTree(sourcePath, destinationPath, userId, depthZero = false, tokens = [], replacement = null, req = null, overwriteTarget = null) {
    const source = db.prepare('SELECT id,path FROM folders WHERE user_id=? AND path=?').get(userId, sourcePath);
    if (!source) return false;
    if (!destinationPath || destinationPath.startsWith(sourcePath + '/')) {
      throw Object.assign(new Error('Invalid WebDAV folder copy destination'), { status: 409 });
    }
    const parent = destinationPath.includes('/') ? destinationPath.slice(0, destinationPath.lastIndexOf('/')) : '';
    const name = destinationPath.split('/').pop();
    if (!findFolder(parent, userId)) throw Object.assign(new Error('Destination folder not found'), { status: 409 });
    if ((findFolder(destinationPath, userId) || fileAt(parent, name, userId)) && !replacement) {
      throw Object.assign(new Error('Destination already exists'), { status: 412 });
    }
    const folders = depthZero
      ? [source]
      : db.prepare(`SELECT id,name,path FROM folders WHERE user_id=?
          AND (path=? OR substr(path,1,length(?)+1)=?||'/') ORDER BY LENGTH(path),path`).all(userId, sourcePath, sourcePath, sourcePath);
    const files = depthZero ? [] : db.prepare(`SELECT id,original_name,stored_name,size,mime,folder,storage_root FROM files WHERE user_id=? AND trashed_at IS NULL
      AND (folder=? OR substr(folder,1,length(?)+1)=?||'/') ORDER BY id`).all(userId, sourcePath, sourcePath, sourcePath);
    const bytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
    if (!Number.isSafeInteger(bytes)) throw Object.assign(new Error('Folder size is invalid'), { status: 400 });
    const reservation = bytes > 0 ? reserveUserQuota(db, userId, bytes, { operation: 'webdav-folder-copy' }) : null;
    const copied = [];
    try {
      const copiedFiles = files.map(file => {
        let storedName;
        const destinationFolder = depthZero ? '' : destinationPath + file.folder.slice(sourcePath.length);
        for (let attempt = 0; attempt < 5; attempt++) {
          storedName = dbModule.uniqueStoredName(file.original_name);
          try { managedFiles.copyStoredFileOwned(file, { user_id: userId, stored_name: storedName, storage_root: 'subtree', folder: destinationFolder }); copied.push({ storedName, folder: destinationFolder }); return { ...file, newStoredName: storedName }; }
          catch (error) { if (error.code !== 'EEXIST' || attempt === 4) throw error; }
        }
      });
      const now = new Date().toISOString();
      const commit = db.transaction(() => {
        assertUnlocked(userId, [destinationPath], tokens);
        const current = db.prepare('SELECT path FROM folders WHERE id=? AND user_id=?').get(source.id, userId);
        if (!current || current.path !== sourcePath) {
          throw Object.assign(new Error('Destination or source changed during folder copy'), { status: 409 });
        }
        // Files are copied before the database transaction so the filesystem
        // work cannot hold SQLite's write lock. Re-read the complete logical
        // tree now and reject the commit if it changed while being copied.
        const currentFolders = depthZero
          ? [db.prepare('SELECT id,name,path FROM folders WHERE id=? AND user_id=?').get(source.id, userId)].filter(Boolean)
          : db.prepare(`SELECT id,name,path FROM folders WHERE user_id=?
              AND (path=? OR substr(path,1,length(?)+1)=?||'/') ORDER BY LENGTH(path),path`)
            .all(userId, sourcePath, sourcePath, sourcePath);
        const currentFiles = depthZero ? [] : db.prepare(`SELECT id,original_name,stored_name,size,mime,folder,storage_root FROM files
          WHERE user_id=? AND trashed_at IS NULL
            AND (folder=? OR substr(folder,1,length(?)+1)=?||'/') ORDER BY id`)
          .all(userId, sourcePath, sourcePath, sourcePath);
        const expectedFolders = folders.map(({ id, name: folderName, path: folderPath }) => ({ id, name: folderName, path: folderPath }));
        if (JSON.stringify(currentFolders) !== JSON.stringify(expectedFolders) ||
            JSON.stringify(currentFiles) !== JSON.stringify(files)) {
          throw Object.assign(new Error('Source folder changed during folder copy'), { status: 409 });
        }
        if (replacement) removeReplacedCollection(replacement, tokens);
        if (findFolder(destinationPath, userId) || fileAt(parent, name, userId)) {
          throw Object.assign(new Error('Destination changed during folder copy'), { status: 409 });
        }
        const write = () => {
          assertUserQuota(db, userId, bytes);
          const insertFolder = db.prepare('INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)');
          const mapped = new Map();
          for (const folder of folders) {
            const nextPath = folder.path === sourcePath ? destinationPath : destinationPath + folder.path.slice(sourcePath.length);
            const nextName = folder.path === sourcePath ? name : folder.name;
            insertFolder.run(nextName, nextPath, now, userId);
            mapped.set(folder.path, nextPath);
          }
          const insertFile = db.prepare(`INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
            VALUES(?,?,?,?,?,?,?,?)`);
          for (const file of copiedFiles) {
            const nextFolder = mapped.get(file.folder);
            if (!nextFolder) throw new Error('Copied file has no destination folder');
            insertFile.run(file.original_name, file.newStoredName, file.size, file.mime, now, nextFolder, userId, 'subtree');
          }
          db.prepare('UPDATE webdav_locks SET lock_null=0 WHERE user_id=? AND root_path=? AND lock_null=1')
            .run(userId, destinationPath);
          const copiedRoot = db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?').get(userId, destinationPath);
          if (!copiedRoot) throw new Error('Copied collection root was not created');
          recordMutationAudit(req, 'webdav.copy', 'folder', copiedRoot.id);
          if (replacement) recordMutationAudit(req, 'webdav.overwrite', overwriteTarget.type, overwriteTarget.id);
        };
        return reservation ? consumeQuotaReservation(db, reservation.id, userId, write) : write();
      });
      commit.immediate();
      return true;
    } catch (error) {
      for (const item of copied.reverse()) {
        try { fs.unlinkSync(managedFiles.ownerPath({ user_id: userId, stored_name: item.storedName, storage_root: 'subtree', folder: item.folder }, 'active')); }
        catch (cleanupError) { if (cleanupError.code !== 'ENOENT') console.error('[DumpBox WebDAV] Folder copy rollback failed:', cleanupError.message); }
      }
      if (reservation) {
        try { releaseQuotaReservation(db, reservation.id, userId); }
        catch (cleanupError) { console.error('[DumpBox WebDAV] Folder-copy reservation cleanup failed:', cleanupError.message); }
      }
      throw error;
    }
  }

  function xmlEscape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;',
      '"': '&quot;', "'": '&apos;'
    })[ch]);
  }

  const lockTokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
  const lockPathMatches = (lock, candidate) => candidate === lock.root_path ||
    (lock.depth === 'infinity' && candidate.startsWith(lock.root_path ? lock.root_path + '/' : ''));

  function submittedLockTokens(req) {
    const values = `${req.headers.if || ''} ${req.headers['lock-token'] || ''}`;
    return [...values.matchAll(/<\s*(opaquelocktoken:[A-Za-z0-9._:-]{16,200})\s*>/gi)].map(match => match[1]);
  }

  function assertUnlocked(userId, paths, tokens = []) {
    const now = Date.now();
    db.prepare('DELETE FROM webdav_locks WHERE user_id=? AND expires_at<=?').run(userId, now);
    const accepted = new Set(tokens.map(lockTokenHash));
    const locks = db.prepare('SELECT root_path,token_hash,depth FROM webdav_locks WHERE user_id=? AND expires_at>?').all(userId, now);
    for (const lock of locks) {
      if (paths.some(candidate => lockPathMatches(lock, candidate)) && !accepted.has(lock.token_hash)) {
        throw Object.assign(new Error('WebDAV resource is locked'), { status: 423 });
      }
    }
  }

  function lockXml(token, scope, depth, timeoutSeconds, owner, rootHref) {
    return '<?xml version="1.0" encoding="utf-8"?>' +
      '<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
      `<D:locktype><D:write/></D:locktype><D:lockscope><D:${scope}/></D:lockscope>` +
      `<D:depth>${depth}</D:depth><D:owner>${xmlEscape(owner)}</D:owner>` +
      `<D:timeout>Second-${timeoutSeconds}</D:timeout><D:locktoken><D:href>${xmlEscape(token)}</D:href></D:locktoken>` +
      `<D:lockroot><D:href>${xmlEscape(rootHref)}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`;
  }

  function activeLocksForPath(userId, resourcePath, prefix) {
    const now = Date.now();
    db.prepare('DELETE FROM webdav_locks WHERE user_id=? AND expires_at<=?').run(userId, now);
    const rows = db.prepare(`SELECT id,user_id,root_path,token_hash,token_ciphertext,scope,depth,owner,created_at,expires_at
      FROM webdav_locks WHERE user_id=? AND expires_at>?`).all(userId, now)
      .filter(lock => lockPathMatches(lock, resourcePath));
    return rows.map(lock => {
      if (!lock.token_ciphertext) {
        throw Object.assign(new Error('An active WebDAV lock token cannot be disclosed; allow the lease to expire or restore its encrypted token.'), {
          status: 503, code: 'WEBDAV_LOCK_TOKEN_UNAVAILABLE'
        });
      }
      const rootIsDirectory = !!db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=?').get(userId, lock.root_path);
      const rootParent = lock.root_path.includes('/') ? lock.root_path.slice(0, lock.root_path.lastIndexOf('/')) : '';
      const rootName = lock.root_path.split('/').pop();
      return {
        ...lock,
        token: decryptLockToken(lock.token_ciphertext, lock.user_id, lock.token_hash),
        rootHref: rootIsDirectory ? hrefFor(prefix, lock.root_path, '', true) : hrefFor(prefix, rootParent, rootName, false)
      };
    });
  }

  function lockDiscoveryXml(locks) {
    const active = locks.filter(lock => lock.token).map(lock =>
      '<D:activelock><D:locktype><D:write/></D:locktype>' +
      `<D:lockscope><D:${xmlEscape(lock.scope)}/></D:lockscope>` +
      `<D:depth>${xmlEscape(lock.depth)}</D:depth><D:owner>${xmlEscape(lock.owner)}</D:owner>` +
      `<D:timeout>Second-${Math.max(0, Math.ceil((lock.expires_at - Date.now()) / 1000))}</D:timeout>` +
      `<D:locktoken><D:href>${xmlEscape(lock.token)}</D:href></D:locktoken>` +
      `<D:lockroot><D:href>${xmlEscape(lock.rootHref)}</D:href></D:lockroot></D:activelock>`
    ).join('');
    return `<D:lockdiscovery>${active}</D:lockdiscovery>`;
  }

  function createOrRefreshLock(req, res, userId, folder, exists, isDirectory) {
    const tokens = submittedLockTokens(req);
    const body = typeof req.body === 'string' ? req.body : '';
    const refresh = !body.trim();
    const now = Date.now();
    const timeoutHeader = String(req.headers.timeout || 'Second-3600');
    const timeoutMatch = /(?:^|,)\s*Second-(\d+)\s*(?:,|$)/i.exec(timeoutHeader);
    const timeoutSeconds = timeoutMatch ? Math.max(60, Math.min(86400, Number(timeoutMatch[1]))) : 3600;
    const expiresAt = now + timeoutSeconds * 1000;
    let token;
    let status;
    let owner = '';
    let scope;

    const update = db.transaction(() => {
      db.prepare('DELETE FROM webdav_locks WHERE user_id=? AND expires_at<=?').run(userId, now);
      if (refresh) {
        if (tokens.length !== 1) throw Object.assign(new Error('A lock token is required to refresh a lock'), { status: 400 });
        const tokenHash = lockTokenHash(tokens[0]);
        const current = db.prepare('SELECT id,token_hash,scope,depth,owner FROM webdav_locks WHERE user_id=? AND root_path=? AND token_hash=? AND expires_at>?').get(userId, folder, tokenHash, now);
        if (!current) throw Object.assign(new Error('Lock not found'), { status: 409 });
        db.prepare('UPDATE webdav_locks SET expires_at=?,token_ciphertext=? WHERE user_id=? AND root_path=? AND token_hash=?')
          .run(expiresAt, encryptLockToken(tokens[0], userId, tokenHash), userId, folder, tokenHash);
        token = tokens[0]; status = 200;
        owner = current.owner;
        scope = current.scope;
        return { scope: current.scope, depth: current.depth, id: Number(current.id) };
      }

      if (!exists) {
        const parent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
        const name = folder.split('/').pop();
        if (!name || !findFolder(parent, userId)) {
          throw Object.assign(new Error('Lock-null resource parent does not exist'), { status: 409 });
        }
      }
      const lockScopeMatch = /<(?:[A-Za-z_][\w.-]*:)?lockscope\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?lockscope\s*>/i.exec(body);
      const requestedScopes = lockScopeMatch
        ? [...lockScopeMatch[1].matchAll(/<(?:[A-Za-z_][\w.-]*:)?(exclusive|shared)\s*\/?\s*>/gi)]
        : [];
      if (requestedScopes.length !== 1 || !/<(?:[A-Za-z_][\w.-]*:)?write\s*\/?\s*>/i.test(body)) {
        throw Object.assign(new Error('A single shared or exclusive write lock scope is required'), { status: 400 });
      }
      scope = requestedScopes[0][1].toLowerCase();
      const requestedDepth = String(req.headers.depth || 'infinity').toLowerCase();
      if (!['0', 'infinity'].includes(requestedDepth)) throw Object.assign(new Error('Invalid lock depth'), { status: 400 });
      if (!exists && req.headers.depth && requestedDepth !== '0') {
        throw Object.assign(new Error('Lock-null resources require depth 0'), { status: 400 });
      }
      const depthHeader = isDirectory ? requestedDepth : '0';
      const related = db.prepare('SELECT root_path,scope,depth FROM webdav_locks WHERE user_id=? AND expires_at>?').all(userId, now);
      const overlaps = related.filter(lock => lockPathMatches(lock, folder) ||
        (depthHeader === 'infinity' && lockPathMatches({ root_path: folder, depth: 'infinity' }, lock.root_path)));
      if (overlaps.some(lock => scope === 'exclusive' || lock.scope === 'exclusive')) {
        throw Object.assign(new Error('WebDAV resource is already locked'), { status: 423 });
      }
      token = `opaquelocktoken:${crypto.randomUUID()}`;
      const tokenHash = lockTokenHash(token);
      const ownerMatch = /<(?:[A-Za-z_][\w.-]*:)?owner\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?owner\s*>/i.exec(body);
      owner = ownerMatch ? ownerMatch[1].replace(/<[^>]*>/g, '').slice(0, 200) : '';
      const inserted = db.prepare(`INSERT INTO webdav_locks(user_id,root_path,token_hash,scope,depth,owner,created_at,expires_at,lock_null,token_ciphertext)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(userId, folder, tokenHash, scope, depthHeader, owner, now, expiresAt, exists ? 0 : 1,
          encryptLockToken(token, userId, tokenHash));
      status = 201;
      return { scope, depth: depthHeader, id: Number(inserted.lastInsertRowid) };
    });

    let lock;
    try { lock = update.immediate(); }
    catch (error) { markAudit(req, 'webdav.lock', 'webdav_lock'); return res.status(error.status || 500).end(); }
    markAudit(req, status === 200 ? 'webdav.lock.refresh' : 'webdav.lock', 'webdav_lock', lock.id);
    res.set({ 'Lock-Token': `<${token}>`, Timeout: `Second-${timeoutSeconds}` });
    const lockParent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
    const lockName = folder.split('/').pop();
    const rootHref = isDirectory ? hrefFor(publicPrefixOf(req), folder, '', true) : hrefFor(publicPrefixOf(req), lockParent, lockName, false);
    return res.status(status).type('application/xml; charset=utf-8').send(lockXml(token, lock.scope, lock.depth, timeoutSeconds, owner, rootHref));
  }

  function releaseLock(req, res, userId, folder) {
    const tokens = submittedLockTokens(req);
    if (tokens.length !== 1) { markAudit(req, 'webdav.unlock', 'webdav_lock'); return res.status(400).end(); }
    const current = db.prepare('SELECT id FROM webdav_locks WHERE user_id=? AND root_path=? AND token_hash=?')
      .get(userId, folder, lockTokenHash(tokens[0]));
    const removed = db.prepare('DELETE FROM webdav_locks WHERE user_id=? AND root_path=? AND token_hash=?')
      .run(userId, folder, lockTokenHash(tokens[0]));
    markAudit(req, 'webdav.unlock', 'webdav_lock', current?.id ?? null);
    return res.status(removed.changes === 1 ? 204 : 409).end();
  }

  function collectionHasActiveShares(folder, userId, now) {
    const prefix = `${dbModule.escapeLike(folder)}/%`;
    const fileMatch = `(f.folder=? OR f.folder LIKE ? ESCAPE '\\')`;
    const ancestors = [];
    let parent = folder;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      if (parent) ancestors.push(parent);
    }
    const folderMatch = `(d.path=? OR d.path LIKE ? ESCAPE '\\'${ancestors.length ? ` OR d.path IN (${ancestors.map(() => '?').join(',')})` : ''})`;
    const folderParams = [folder, prefix, ...ancestors];
    if (db.prepare(`SELECT 1 FROM shares s JOIN files f ON f.id=s.file_id
      WHERE f.user_id=? AND ${fileMatch} AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at>?) LIMIT 1`)
      .get(userId, folder, prefix, now)) return true;
    if (db.prepare(`SELECT 1 FROM folder_shares s JOIN folders d ON d.id=s.folder_id
      WHERE d.user_id=? AND ${folderMatch} AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at>?) LIMIT 1`)
      .get(userId, ...folderParams, now)) return true;
    const bundle = db.prepare(`SELECT 1 FROM share_bundles b
      WHERE b.revoked_at IS NULL AND (b.expires_at IS NULL OR b.expires_at>?) AND (
        EXISTS (SELECT 1 FROM share_bundle_items i JOIN files f ON f.id=i.file_id
          WHERE i.bundle_id=b.id AND f.user_id=? AND ${fileMatch}) OR
        EXISTS (SELECT 1 FROM share_bundle_items i JOIN folders d ON d.id=i.folder_id
          WHERE i.bundle_id=b.id AND d.user_id=? AND ${folderMatch})
      ) LIMIT 1`).get(now, userId, folder, prefix, userId, ...folderParams);
    return !!bundle;
  }

  function deleteCollection(folder, folderRow, userId, req, tokens) {
    // Only the virtual root (@dump) itself is protected; its descendants are
    // normal user-manageable collections and go through the Trash lifecycle.
    if (!folder || folder === dbModule.DUMP_FOLDER) {
      throw Object.assign(new Error('This collection cannot be deleted through WebDAV'), { status: 403 });
    }
    if (typeof audit?.record !== 'function') {
      throw Object.assign(new Error('Security audit service is unavailable'), { status: 503 });
    }
    const prefix = `${dbModule.escapeLike(folder)}/%`;
    const fileRows = db.prepare(`SELECT id,stored_name,folder,original_name,size FROM files
      WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
      .all(userId, folder, prefix);
    const folderRows = db.prepare(`SELECT id,path,name FROM folders
      WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\') ORDER BY id`)
      .all(userId, folder, prefix);
    if (!folderRows.some(item => item.id === folderRow.id)) {
      throw Object.assign(new Error('Collection changed during deletion'), { status: 409 });
    }
    const lockPaths = () => db.prepare(`SELECT root_path FROM webdav_locks
      WHERE user_id=? AND expires_at>? AND (root_path=? OR root_path LIKE ? ESCAPE '\\')`)
      .all(userId, Date.now(), folder, prefix).map(item => item.root_path);
    const paths = [
      ...folderRows.map(item => item.path),
      ...fileRows.map(item => item.folder ? `${item.folder}/${item.original_name}` : item.original_name),
      ...lockPaths()
    ];
    assertUnlocked(userId, paths, tokens);
    const now = new Date().toISOString();
    if (collectionHasActiveShares(folder, userId, now)) {
      throw Object.assign(new Error('Collection has active share links'), { status: 409 });
    }
    const activeFiles = db.prepare(`SELECT id FROM files
      WHERE user_id=? AND trashed_at IS NULL AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
      .all(userId, folder, prefix);
    const movedToTrash = [];
    try {
      for (const item of activeFiles) {
        const result = fileLifecycle.trashOne(item.id, userId, { req });
        if (!result || result.missing) throw Object.assign(new Error('A collection file changed during deletion'), { status: 409 });
        movedToTrash.push(item.id);
      }

      db.transaction(() => {
        const currentFiles = db.prepare(`SELECT id,stored_name,folder,original_name,size FROM files
          WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
          .all(userId, folder, prefix);
        const currentFolders = db.prepare(`SELECT id,path,name FROM folders
          WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\') ORDER BY id`)
          .all(userId, folder, prefix);
        if (JSON.stringify(currentFiles) !== JSON.stringify(fileRows) ||
            JSON.stringify(currentFolders) !== JSON.stringify(folderRows) ||
            db.prepare(`SELECT 1 FROM files WHERE user_id=? AND trashed_at IS NULL
              AND (folder=? OR folder LIKE ? ESCAPE '\\') LIMIT 1`).get(userId, folder, prefix)) {
          throw Object.assign(new Error('Collection contents changed during deletion'), { status: 409 });
        }
        const commitTime = new Date().toISOString();
        if (collectionHasActiveShares(folder, userId, commitTime)) {
          throw Object.assign(new Error('Collection acquired an active share during deletion'), { status: 409 });
        }
        assertUnlocked(userId, [...paths, ...lockPaths()], tokens);
        const affectedBundles = db.prepare(`SELECT DISTINCT bundle_id FROM share_bundle_items
          WHERE folder_id IN (SELECT id FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\'))`)
          .all(userId, folder, prefix);
        db.prepare(`DELETE FROM folder_shares WHERE folder_id IN
          (SELECT id FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\'))`)
          .run(userId, folder, prefix);
        db.prepare(`DELETE FROM share_bundle_items WHERE folder_id IN
          (SELECT id FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\'))`)
          .run(userId, folder, prefix);
        for (const folderRow of folderRows) {
          db.prepare('DELETE FROM fs_dir_inodes WHERE user_id=? AND folder=?').run(userId, folderRow.path);
        }
        db.prepare(`DELETE FROM folders WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')`)
          .run(userId, folder, prefix);
        db.prepare(`DELETE FROM webdav_locks WHERE user_id=? AND (root_path=? OR root_path LIKE ? ESCAPE '\\')`)
          .run(userId, folder, prefix);
        for (const { bundle_id: bundleId } of affectedBundles) {
          if (!db.prepare('SELECT 1 FROM share_bundle_items WHERE bundle_id=? LIMIT 1').get(bundleId)) {
            db.prepare('DELETE FROM share_bundles WHERE id=?').run(bundleId);
          }
        }
        audit.record(req, { action: 'webdav.delete', actorUserId: userId,
          targetType: 'folder', targetId: String(folderRow.id), result: 'success' });
      }).immediate();
      // The ZIP/DB tree no longer knows this folder; remove its physical
      // mirror so the reconciler does not re-create the deleted row.
      removePhysicalFolderTree(ACTIVE, userId, folder);
      req.webdavAuditHandled = true;
    } catch (error) {
      for (const fileId of movedToTrash.reverse()) {
        try {
          const restored = fileLifecycle.restoreOne(fileId, userId, { req, quotaExempt: true });
          if (!restored || restored.missing) throw new Error('Trashed collection file could not be restored');
        } catch (rollbackError) {
          error.rollbackError = error.rollbackError || rollbackError;
          console.error('[DumpBox WebDAV] Collection DELETE rollback left a file in Trash:', fileId, rollbackError.message);
        }
      }
      throw error;
    }
  }

  // RFC 4918: multistatus hrefs are relative to the request URL. When the
  // public mount includes a proxy prefix (/dumpbox/webdav) but the internal
  // mount does not (/webdav), clients such as GVFS/Nemo reject hrefs that omit
  // it. The prefix is derived per request from req.originalUrl.
  function hrefFor(prefix, folder, name, isDirectory) {
    // `folder` is a logical SQLite path; translate it back to the public
    // virtual path so multistatus hrefs stay within the mounted collection.
    // An empty folder is the collection root itself, whose href is the mount
    // point; virtual FILES is passed explicitly for root-level file children.
    let parts = folder ? vr.fromLogical(folder).split('/') : [];
    if (name) parts.push(name);
    const encoded = parts.map(encodeURIComponent).join('/');
    return (prefix || '') + '/webdav/' + encoded + (isDirectory && encoded ? '/' : '');
  }

  function publicPrefixOf(req) {
    const original = String(req.originalUrl || req.url || '');
    const match = /^(\/[^/]+)\/webdav(?:\/|$)/.exec(original);
    const prefix = match ? match[1] : publicPrefix;
    return prefix && prefix.length <= 64 && /^\/[A-Za-z0-9._~-]+$/.test(prefix) ? prefix : '';
  }

  function responseXml(entries) {
    const body = entries.map((entry) => {
      const href = xmlEscape(entry.href);
      const resourceType = entry.directory ? '<D:collection/>' : '';
      const length = entry.directory ? '' :
        `<D:getcontentlength>${Number(entry.size) || 0}</D:getcontentlength>`;
      const contentType = entry.directory ? '' :
        `<D:getcontenttype>${xmlEscape(entry.mime || 'application/octet-stream')}</D:getcontenttype>`;
      const etag = entry.directory || !entry.etag ? '' :
        `<D:getetag>${xmlEscape(entry.etag)}</D:getetag>`;
      const supportedLock = '<D:supportedlock>' +
        '<D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>' +
        '<D:lockentry><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>' +
        '</D:supportedlock>';
      const lockDiscovery = lockDiscoveryXml(entry.locks || []);
      const modified = entry.modified ? new Date(entry.modified) : new Date(0);
      const lastModified = Number.isNaN(modified.getTime())
        ? new Date(0).toUTCString() : modified.toUTCString();
      // Some clients use DAV:displayname instead of the href basename. Always
      // derive it from the same logical name the href uses, never from the
      // generated physical stored_name.
      const displayName = entry.displayname === undefined || entry.displayname === null
        ? '' : String(entry.displayname);

      return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>` +
        `<D:resourcetype>${resourceType}</D:resourcetype>` +
        `${displayName ? `<D:displayname>${xmlEscape(displayName)}</D:displayname>` : ''}` +
        `${length}${contentType}${etag}` +
        `${supportedLock}` +
        `${lockDiscovery}` +
        `<D:getlastmodified>${xmlEscape(lastModified)}</D:getlastmodified>` +
        `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    }).join('');

    return '<?xml version="1.0" encoding="utf-8"?>' +
      '<D:multistatus xmlns:D="DAV:">' + body + '</D:multistatus>';
  }

  function router() {
    const r = Router();

    r.use((req, res, next) => {
      const attempt = throttle?.check(`webdav:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
      // Authenticate before honouring the block: a valid device password must
      // always work and clear stale failures, so a client that retried with an
      // old password is not locked out after the user rotates it. Brute-force
      // attempts (invalid credentials) are still rate-limited below.
      const auth = authenticate(req);
      if (auth) {
        throttle?.recordSuccess(attempt?.bucket);
        req.webdavAuth = auth;
        res.once('finish', () => {
          if (req.webdavAuditHandled) return;
          if (!audit) return;
          const events = [...(req.webdavAuditEvents || []), req.webdavAudit].filter(Boolean);
          for (const event of events) {
            try {
              audit.record(req, { ...event, actorUserId: auth.userId,
                result: res.statusCode >= 200 && res.statusCode < 400 ? 'success' : 'failure' });
            } catch (error) { console.error('[DumpBox WebDAV] Audit event could not be recorded:', error.message); }
          }
        });
        return next();
      }
      if (attempt?.blocked) {
        res.set('Retry-After', String(attempt.retryAfterSeconds));
        res.set('WWW-Authenticate', 'Basic realm="DumpBox WebDAV", charset="UTF-8"');
        return res.status(429).type('text/plain')
          .send('Too many failed WebDAV sign-in attempts. Check the username and device password, then wait before retrying.');
      }
      if (attempt) throttle?.recordFailure(attempt.bucket);
      try { audit?.record(req, { action: 'auth.webdav.failure', targetType: 'webdav', targetId: 'endpoint', result: 'failure' }); }
      catch (error) {
        console.error('[DumpBox WebDAV] Failed authentication audit could not be recorded:', String(error.message || error).slice(0, 200));
        res.set('WWW-Authenticate', 'Basic realm="DumpBox WebDAV", charset="UTF-8"');
        return res.status(503).end();
      }
      res.set('WWW-Authenticate', 'Basic realm="DumpBox WebDAV", charset="UTF-8"');
      return res.status(401).end();
    });
    r.use(require('express').text({ type: ['application/xml', 'text/xml'], limit: '32kb' }));

    r.options('/{*path}', (_req, res) => {
      res.set('DAV', '1, 2');
      res.set('Allow', 'OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK');
      res.status(200).end();
    });

    r.all('/{*path}', async (req, res) => {
      // Canonical collection URL: redirect plain GET/HEAD on the bare
      // "/webdav" mount (no trailing slash) to the trailing-slash form so
      // clients keep one canonical root. WebDAV methods keep working on both
      // forms; only simple browser-style requests get the redirect.
      if (req.path === '/' && req.originalUrl && /\/webdav$/.test(req.originalUrl) &&
          (req.method === 'GET' || req.method === 'HEAD')) {
        return res.redirect(308, req.originalUrl.replace(/webdav$/, 'webdav/'));
      }
      let folder;
      let publicFolder;
      try {
        publicFolder = folderPathFromRequest(req);
        folder = vr.toLogical(publicFolder);
      } catch (error) {
        return res.status(error.status || 400).end();
      }

      try {
        const uid = req.webdavAuth.userId;
        const method = req.method.toUpperCase();
        // The two virtual roots (and their internal logical names) are
        // browse-only. Reject every mutating method at the root itself; the
        // children remain fully manageable under the normal Trash rules.
        if (vr.isRootPath(folder) && !['PROPFIND', 'GET', 'HEAD', 'OPTIONS'].includes(method)) {
          return res.status(403).end();
        }
        const name = folder ? folder.split('/').pop() : '';
        const parent = folder.includes('/')
          ? folder.slice(0, folder.lastIndexOf('/')) : '';
        // Public parent path for multistatus self-hrefs. The logical `parent`
        // is '' for a top-level FILES file, which would otherwise emit a
        // collection-root href and break real GVFS clients (Response invalid).
        const publicParent = publicFolder.includes('/')
          ? publicFolder.slice(0, publicFolder.lastIndexOf('/')) : '';
        const row = name ? fileAt(parent, name, uid) : null;
        const isDirectory = findFolder(folder, uid);
        const lockNull = !row && !isDirectory
          ? db.prepare('SELECT id FROM webdav_locks WHERE user_id=? AND root_path=? AND lock_null=1 AND expires_at>?').get(uid, folder, Date.now())
          : null;

        if (!isDirectory && !row && !['PUT', 'MKCOL', 'LOCK', 'UNLOCK'].includes(method) &&
            !(lockNull && ['DELETE', 'PROPFIND'].includes(method))) return res.status(404).end();

        if (method === 'LOCK') return createOrRefreshLock(req, res, uid, folder, !!(isDirectory || row), isDirectory);
        if (method === 'UNLOCK') return releaseLock(req, res, uid, folder);

        const lockTokens = submittedLockTokens(req);
        if (['PUT', 'MKCOL', 'DELETE', 'MOVE'].includes(method)) assertUnlocked(uid, [folder], lockTokens);

        if (method === 'PROPFIND') {
          const propfindTarget = isDirectory
            ? db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?').get(uid, folder)?.id ?? null
            : lockNull?.id ?? row?.id ?? null;
          const propfindTargetType = isDirectory ? 'folder' : lockNull ? 'webdav_lock' : 'file';
          // Keep a failure event queued before lock discovery/property
          // generation can fail. Successful responses write atomically below
          // and suppress this finish-time fallback.
          markAudit(req, 'webdav.propfind', propfindTargetType, propfindTarget);
          const depth = String(req.headers.depth || '1');
          if (!['0', '1'].includes(depth)) return res.status(403).end();
          const hrefPrefix = publicPrefixOf(req);

          const selfValidators = (!lockNull && !isDirectory && row) ? davFileValidators(row) : null;
          const entries = lockNull ? [{
            href: hrefFor(hrefPrefix, publicParent, name, false),
            displayname: name,
            directory: false,
            size: 0,
            mime: 'application/octet-stream',
            modified: new Date().toISOString(),
            locks: activeLocksForPath(uid, folder, hrefPrefix)
          }] : isDirectory ? [{
            href: hrefFor(hrefPrefix, publicFolder, '', true),
            displayname: publicFolder.split('/').filter(Boolean).pop() || 'DumpBox',
            directory: true,
            modified: new Date().toISOString(),
            locks: activeLocksForPath(uid, folder, hrefPrefix)
          }] : [{
            href: hrefFor(hrefPrefix, publicParent, name, false),
            displayname: name,
            directory: false,
            size: selfValidators?.size ?? row.size,
            mime: row.mime,
            modified: selfValidators?.modified ?? row.created_at,
            etag: selfValidators?.etag,
            locks: activeLocksForPath(uid, folder, hrefPrefix)
          }];

          if (isDirectory && depth === '1') {
            const listing = children(folder, uid, publicFolder === '');
            for (const child of listing.folders) {
              const lockPath = child.lockPath || child.path;
              entries.push({
                href: hrefFor(hrefPrefix, child.virtual ? child.path : child.path, '', true),
                displayname: child.name,
                directory: true,
                modified: child.created_at,
                locks: activeLocksForPath(uid, lockPath, hrefPrefix)
              });
            }
            for (const child of listing.files) {
              const v = davFileValidators(child);
              entries.push({
                href: hrefFor(hrefPrefix, publicFolder, child.name, false),
                displayname: child.name,
                directory: false,
                size: v?.size ?? child.size,
                mime: child.mime,
                modified: v?.modified ?? child.created_at,
                etag: v?.etag,
                locks: activeLocksForPath(uid, folder ? `${folder}/${child.name}` : child.name, hrefPrefix)
              });
            }
          }

          recordMutationAudit(req, 'webdav.propfind', propfindTargetType, propfindTarget);
          res.status(207).type('application/xml; charset=utf-8')
            .send(responseXml(entries));
          return;
        }

        if (method === 'GET' || method === 'HEAD') {
          if (!row) {
            if (folder === '') return res.status(200).end();
            return res.status(404).end();
          }
          markAudit(req, 'webdav.read', 'file', row.id);

          const storedName = path.basename(row.stored_name || '');
          if (!storedName || storedName !== row.stored_name) {
            return res.status(500).end();
          }

          let stream;
          try { stream = managedFiles.createReadStreamOwned(row, { area: 'active' }); }
          catch (error) { return res.status(error.status === 503 ? 503 : 404).end(); }
          try {
            const getHeaders = { 'X-Frame-Options': 'DENY' };
            const csp = activeContentCspForMime(row.mime);
            if (csp) getHeaders['Content-Security-Policy'] = csp;
            return sendManagedFile(req, res, managedFiles, storedName, {
              openedStream: stream, mimeType: row.mime || 'application/octet-stream', row,
              disposition: 'none', cacheControl: 'private, no-store', headers: getHeaders,
              onOpen: () => {
                req.webdavAuditHandled = true;
                if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503 });
                try{audit.record(req, { action: 'webdav.read', actorUserId: req.webdavAuth.userId,
                  targetType: 'file', targetId: String(row.id), result: 'success' })}
                catch(cause){throw Object.assign(new Error('Security audit service is unavailable',{cause}),{status:503})}
              }
            });
          } catch (error) {
            if (!res.headersSent) return res.status(error.status === 503 ? 503 : 404).end();
            return res.destroy(error);
          }
        }

        if (method === 'PUT') {
          markAudit(req, 'webdav.put', 'file', row?.id ?? null);
          // The @dump virtual root is protected by the root guard; descendants
          // (including direct files under DUMP) are user-manageable.
          if (!name) {
            return res.status(409).end();
          }

          const destinationFolder = parent;
          if (!findFolder(destinationFolder, uid)) return res.status(409).end();

          const existing = fileAt(destinationFolder, name, uid);
          let quotaReservation = null;
          let quotaReservationConsumed = false;
          const temp = path.join(
            ACTIVE,
            `.webdav-upload-${crypto.randomBytes(16).toString('hex')}`
          );
          let size = 0;
          // Chunked PUTs have no Content-Length, so the stream itself must stop
          // once the pre-reserved quota headroom is consumed.
          let quotaLimitBytes = maxUploadBytes;

          const limiter = new (require('node:stream').Transform)({
            transform(chunk, _encoding, callback) {
              size += chunk.length;
              const additional = existing ? Math.max(0, size - Number(existing.size || 0)) : size;
              if (size > maxUploadBytes || additional > quotaLimitBytes) {
                callback(Object.assign(new Error('Upload too large'), { status: 413 }));
              } else callback(null, chunk);
            }
          });

          try {
            const declaredLength = req.get('content-length');
            if (declaredLength !== undefined) {
              if (!/^[0-9]+$/.test(declaredLength)) return res.status(400).end();
              const expectedBytes = Number(declaredLength);
              if (!Number.isSafeInteger(expectedBytes) || expectedBytes > maxUploadBytes) return res.status(413).end();
              const additionalBytes = existing ? Math.max(0, expectedBytes - Number(existing.size || 0)) : expectedBytes;
              if (additionalBytes > 0) quotaReservation = reserveUserQuota(db, uid, additionalBytes, { operation: 'webdav-put' });
              quotaLimitBytes = additionalBytes;
            } else {
              // Reserve capped headroom before writing any bytes. The
              // reservation is released in finally on abort/failure and
              // consumed atomically with the file-row commit on success.
              const stats = assertUserQuota(db, uid, 1);
              let reserveBytes = Math.min(
                stats.quotaBytes - stats.usedBytes - stats.reservedBytes,
                maxUploadBytes
              );
              try {
                const free = fs.statfsSync(path.dirname(ACTIVE));
                reserveBytes = Math.min(reserveBytes, Math.max(0, free.bavail * free.bsize - 64 * 1024 * 1024));
              } catch {}
              if (reserveBytes < 1) throw Object.assign(new Error('Storage quota exceeded'), { status: 413 });
              quotaReservation = reserveUserQuota(db, uid, reserveBytes, { operation: 'webdav-put-chunked' });
              quotaLimitBytes = reserveBytes;
            }
            await pipeline(req, limiter, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));

            const storedName = existing
              ? existing.stored_name
              : dbModule.uniqueStoredName(name);
            const destination = existing
              ? (existing.storage_root === 'subtree'
                  ? managedFiles.ownerPath(existing, 'active')
                  : managedFiles.resolve(existing.stored_name, 'active', true))
              : (() => {
                  const newRow = { user_id: uid, stored_name: storedName, storage_root: 'subtree', folder: destinationFolder };
                  managedFiles.ensureRowParent(newRow);
                  return managedFiles.ownerPath(newRow, 'active');
                })();
            const mime = inferFileMimeSync(temp, { declaredMime: req.headers['content-type'], name });

            if (existing) {
              if (!fs.existsSync(destination)) {
                const gone = new Error('Destination no longer exists');
                gone.status = 409;
                throw gone;
              }

              const backupFile = path.join(
                ACTIVE,
                `.webdav-replace-${crypto.randomBytes(16).toString('hex')}`
              );

              const backupInfo=claimFileNoReplace(destination,backupFile);
              let replacementInfo=null;
              try {
                fs.linkSync(temp,destination);
                replacementInfo=fs.lstatSync(destination);
                fs.unlinkSync(temp);
                const updateFile=db.transaction(()=>{
                  const writeUpdate=()=>{
                   assertUnlocked(uid, [folder], lockTokens);
                   assertUserQuota(db,uid,Math.max(0,size-Number(existing.size||0)));
                   const result = db.prepare(
                    'UPDATE files SET size = ?, mime = ? WHERE id = ? AND user_id = ?'
                   ).run(size, mime, existing.id, uid);
                   if (result.changes !== 1) throw Object.assign(new Error('File record changed during replacement'), { status: 409 });
                   recordMutationAudit(req, 'webdav.put', 'file', existing.id);
                   return result;
                  };
                  if(quotaReservation)return consumeQuotaReservation(db,quotaReservation.id,uid,writeUpdate);
                  return writeUpdate();
                });
                updateFile.immediate();
                if(quotaReservation)quotaReservationConsumed=true;
              } catch (error) {
                try { unlinkIfSame(destination,replacementInfo); } catch (cleanupError) {
                  console.error('[DumpBox WebDAV] PUT replacement cleanup failed:',cleanupError.message);
                }
                try { claimFileNoReplace(backupFile,destination); } catch (restoreError) {
                  console.error('[DumpBox WebDAV] PUT rollback failed:', restoreError.message);
                }
                throw error;
              }

              try{unlinkIfSame(backupFile,backupInfo)}catch(cleanupError){
                console.error('[DumpBox WebDAV] PUT backup cleanup pending:',backupFile,cleanupError.message);
              }
              return res.status(204).end();
            }

            let committedInfo=null;
            try {
              fs.linkSync(temp,destination);
              committedInfo=fs.lstatSync(destination);
              fs.unlinkSync(temp);
              const insertFile=db.transaction(()=>{
                const writeInsert=()=>{
                 assertUnlocked(uid, [folder], lockTokens);
                 assertUserQuota(db,uid,size);
                 const inserted = db.prepare(`
                  INSERT INTO files (original_name, stored_name, size, mime, created_at, folder, user_id, storage_root)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 `).run(
                  name, storedName, size, mime,
                  new Date().toISOString(), destinationFolder, uid, 'subtree'
                 );
                 db.prepare('UPDATE webdav_locks SET lock_null=0 WHERE user_id=? AND root_path=? AND lock_null=1').run(uid, folder);
                 recordMutationAudit(req, 'webdav.put', 'file', Number(inserted.lastInsertRowid));
                 return inserted;
                };
                if(quotaReservation)return consumeQuotaReservation(db,quotaReservation.id,uid,writeInsert);
                return writeInsert();
              });
              insertFile.immediate();
              if(quotaReservation)quotaReservationConsumed=true;
            } catch (error) {
              try { unlinkIfSame(destination,committedInfo); } catch (cleanupError) {
                console.error('[DumpBox WebDAV] PUT new-file cleanup failed:',cleanupError.message);
              }
              throw error;
            }

            return res.status(201).end();
          } catch (error) {
            try { fs.rmSync(temp, { force: true }); } catch {}
            if (!res.headersSent) res.status(error.status || 500).end();
            else res.destroy();
          } finally {
            if(quotaReservation&&!quotaReservationConsumed){
              try{releaseQuotaReservation(db,quotaReservation.id,uid)}
              catch(error){console.error('[DumpBox WebDAV] PUT quota reservation cleanup failed:',error.message)}
            }
          }
          return;
        }

        if (method === 'MKCOL') {
          // The virtual root itself is already rejected by the mutating-method
          // root guard above; its descendants are normal user collections.
          if (!folder) {
            return res.status(409).end();
          }
          if (!findFolder(parent, uid)) return res.status(409).end();
          if (findFolder(folder, uid) || fileAt(parent, name, uid)) return res.status(405).end();

          let mirrorAttempted = false;
          try {
            const createFolder = db.transaction(() => {
              assertUnlocked(uid, [folder], lockTokens);
              const inserted = db.prepare('INSERT INTO folders (name, path, created_at, user_id) VALUES (?, ?, ?, ?)')
                .run(name, folder, new Date().toISOString(), uid);
              // Mirror the logical folder physically. Without this, an empty
              // MKCOL folder has no on-disk directory and the reconciler's
              // prune pass removes it again, so SMB/WebDAV/website disagree.
              mirrorAttempted = true;
              ensurePhysicalFolderTree(ACTIVE, uid, folder);
              db.prepare('UPDATE webdav_locks SET lock_null=0 WHERE user_id=? AND root_path=? AND lock_null=1').run(uid, folder);
              recordMutationAudit(req, 'webdav.mkcol', 'folder', Number(inserted.lastInsertRowid));
            });
            createFolder.immediate();
          } catch (error) {
            // Reject a same-user path collision or another schema constraint.
            if (/UNIQUE/.test(error.message)) return res.status(405).end();
            if (mirrorAttempted) pruneEmptyMirrorDirs(ACTIVE, uid, folder);
            throw error;
          }
          return res.status(201).end();
        }

        if (method === 'DELETE') {
          if (!row && !isDirectory && lockNull) {
            markAudit(req, 'webdav.delete', 'webdav_lock', Number(lockNull.id));
            const removeLockNull = db.transaction(() => {
              assertUnlocked(uid, [folder], lockTokens);
              const removed = db.prepare('DELETE FROM webdav_locks WHERE user_id=? AND root_path=? AND lock_null=1')
                .run(uid, folder);
              if (removed.changes === 1) recordMutationAudit(req, 'webdav.delete', 'webdav_lock', Number(lockNull.id));
              return removed;
            });
            const removed = removeLockNull.immediate();
            return res.status(removed.changes === 1 ? 204 : 404).end();
          }
          if (row) {
            markAudit(req, 'webdav.delete', 'file', row.id);
            const removeFile = db.transaction(() => {
              assertUnlocked(uid, [folder], lockTokens);
              // One name in a collection is one WebDAV resource even if
              // duplicate DB rows exist for it (past smb-view adoptions);
              // trash every active row with this name, not just the first.
              const duplicates = db.prepare(
                'SELECT id FROM files WHERE folder=? AND original_name=? AND user_id=? AND trashed_at IS NULL ORDER BY id'
              ).all(parent, name, uid);
              let outcome = null;
              for (const dup of duplicates) {
                if (dup.id !== row.id) markAudit(req, 'webdav.delete', 'file', dup.id, true);
                const one = fileLifecycle.trashOne(dup.id, uid, { req });
                if (one && !one.missing) outcome = one;
                else if (!outcome) outcome = one;
              }
              if (outcome && !outcome.missing) {
                db.prepare('DELETE FROM webdav_locks WHERE user_id=? AND root_path=?').run(uid, folder);
              }
              return outcome;
            });
            const result = removeFile.immediate();
            if (!result) return res.status(404).end();
            if (result.missing) return res.status(404).end();
            return res.status(204).end();
          }

          if (!folder) return res.status(403).end();
          const folderRow = db.prepare('SELECT id,path,name FROM folders WHERE user_id=? AND path=?').get(uid, folder);
          if (!folderRow) return res.status(404).end();
          markAudit(req, 'webdav.delete', 'folder', folderRow.id);
          deleteCollection(folder, folderRow, uid, req, lockTokens);
          return res.status(204).end();
        }

        if (method === 'MOVE' || method === 'COPY') {
          const overwriteHeader = String(req.headers.overwrite ?? 'T').toUpperCase();
          if (!['T', 'F'].includes(overwriteHeader)) return res.status(400).end();
          const overwriteAllowed = overwriteHeader === 'T';
          if (isDirectory) {
            const sourceFolderRow = db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?').get(uid, folder);
            markAudit(req, `webdav.${method.toLowerCase()}`, 'folder', sourceFolderRow?.id ?? null);
            if (!folder) return res.status(409).end();
            if (method === 'COPY' && !['infinity', '0', undefined].includes(req.headers.depth)) return res.status(400).end();
            const destinationHeader = req.headers.destination;
            if (!destinationHeader) return res.status(400).end();
            let destinationUrl;
            try { destinationUrl = new URL(destinationHeader, `${req.protocol}://${req.get('host')}`); }
            catch { return res.status(400).end(); }
            if (destinationUrl.host !== req.get('host')) return res.status(502).end();
            let destinationPath;
            try { destinationPath = destinationPathFromUrl(destinationUrl); }
            catch { return res.status(400).end(); }
            destinationPath = vr.toLogical(destinationPath);
            if (vr.isRootPath(destinationPath)) return res.status(403).end();
            const destinationName = destinationPath.split('/').pop();
            const destinationParent = destinationPath.includes('/') ? destinationPath.slice(0, destinationPath.lastIndexOf('/')) : '';
            if (!destinationName || !findFolder(destinationParent, uid)) return res.status(409).end();
            assertUnlocked(uid, [destinationPath], lockTokens);
            if (destinationPath === folder) return res.status(method === 'MOVE' ? 204 : 403).end();
            if (destinationPath.startsWith(folder + '/') || folder.startsWith(destinationPath + '/')) return res.status(409).end();
            const destinationFolderRow = db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?')
              .get(uid, destinationPath);
            const destinationFileRow = fileAt(destinationParent, destinationName, uid);
            const destinationExists = !!(destinationFolderRow || destinationFileRow);
            if (destinationExists && !overwriteAllowed) return res.status(412).end();
            let replacement = null;
            try {
              if (destinationExists) {
                replacement = stageCollectionReplacement(destinationPath, destinationParent, destinationName, uid, req, lockTokens);
              }
              const overwriteTarget = replacement ? {
                type: destinationFolderRow ? 'folder' : 'file',
                id: destinationFolderRow?.id ?? destinationFileRow?.id ?? null
              } : null;
              const changed = method === 'MOVE'
                ? moveFolderTree(folder, destinationPath, uid, lockTokens, replacement, req, overwriteTarget)
                : copyFolderTree(folder, destinationPath, uid, req.headers.depth === '0', lockTokens, replacement, req, overwriteTarget);
              if (!changed) {
                restoreCollectionReplacement(replacement, req);
                return res.status(404).end();
              }
              if (replacement) replacement = null;
              return res.status(destinationExists ? 204 : 201).end();
            } catch (error) {
              restoreCollectionReplacement(replacement, req, error);
              return res.status(error.status || (/SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/.test(error.code || '') ? 412 : 500)).end();
            }
          }
          if (!row) return res.status(404).end();
          markAudit(req, `webdav.${method.toLowerCase()}`, 'file', row.id);

          let source;
          try { source = managedFiles.ownerPath(row, 'active'); }
          catch { return res.status(404).end(); }
          if (!fs.existsSync(source)) return res.status(404).end();

          const destinationHeader = req.headers.destination;
          if (!destinationHeader) return res.status(400).end();

          let destinationUrl;
          try {
            destinationUrl = new URL(destinationHeader, `${req.protocol}://${req.get('host')}`);
          } catch {
            return res.status(400).end();
          }

          if (destinationUrl.host !== req.get('host')) return res.status(502).end();

          let destPath;
          try { destPath = destinationPathFromUrl(destinationUrl); }
          catch { return res.status(400).end(); }
          destPath = vr.toLogical(destPath);
          if (vr.isRootPath(destPath)) return res.status(403).end();

          const destName = destPath.split('/').pop();
          const destFolder = destPath.includes('/')
            ? destPath.slice(0, destPath.lastIndexOf('/')) : '';

          if (!destName || !findFolder(destFolder, uid)) return res.status(409).end();
          assertUnlocked(uid, method === 'MOVE' ? [folder, destPath] : [destPath], lockTokens);
          if (findFolder(destPath, uid)) return res.status(409).end();

          const conflict = fileAt(destFolder, destName, uid);
          if (conflict?.id === row.id && method === 'COPY') return res.status(403).end();
          if (conflict && conflict.id !== row.id && !overwriteAllowed) {
            return res.status(412).end();
          }

          if (method === 'MOVE') {
            if (conflict && conflict.id === row.id &&
                row.folder === destFolder && row.original_name === destName) {
              return res.status(204).end();
            }
            let overwritten = null;
            try {
              if (conflict && conflict.id !== row.id) {
                const trashed = fileLifecycle.trashOne(conflict.id, uid);
                if (!trashed || trashed.missing) throw Object.assign(new Error('Destination changed during WebDAV MOVE'), { status: 409 });
                overwritten = conflict;
              }
              const moveFile = db.transaction(() => {
                assertUnlocked(uid, [folder, destPath], lockTokens);
                const current = db.prepare(`SELECT id,stored_name,folder,original_name,trashed_at
                  FROM files WHERE id=? AND user_id=?`).get(row.id, uid);
                if (!current || current.stored_name !== row.stored_name || current.folder !== row.folder ||
                    current.original_name !== row.original_name || current.trashed_at !== null) {
                  throw Object.assign(new Error('Source file changed during WebDAV MOVE'), { status: 409 });
                }
                if (!findFolder(destFolder, uid) || findFolder(destPath, uid)) {
                  throw Object.assign(new Error('Destination changed during WebDAV MOVE'), { status: 409 });
                }
                const target = fileAt(destFolder, destName, uid);
                if (target && target.id !== row.id) {
                  throw Object.assign(new Error('Destination already exists'), { status: 412 });
                }
                const update = db.prepare(
                  'UPDATE files SET folder = ?, original_name = ? WHERE id = ? AND user_id = ? AND trashed_at IS NULL'
                ).run(destFolder, destName, row.id, uid);
                if (update.changes !== 1) throw Object.assign(new Error('Source file not found'), { status: 404 });
                db.prepare('UPDATE webdav_locks SET root_path=? WHERE user_id=? AND root_path=?').run(destPath, uid, folder);
                db.prepare('UPDATE webdav_locks SET lock_null=0 WHERE user_id=? AND root_path=? AND lock_null=1').run(uid, destPath);
                recordMutationAudit(req, 'webdav.move', 'file', row.id);
                if (overwritten) recordMutationAudit(req, 'webdav.overwrite', 'file', overwritten.id);
              });
              moveFile.immediate();
              try {
                const moveRow = { user_id: uid, stored_name: row.stored_name, storage_root: 'subtree', folder: destFolder };
                managedFiles.ensureRowParent(moveRow);
                const movedTo = managedFiles.ownerPath(moveRow, 'active');
                if (source !== movedTo) renameSync(source, movedTo);
              } catch (mirrorError) {
                try { rollbackFileMove(uid, row.folder, folder, destPath, row.id, row.original_name); }
                catch (rollbackError) { console.error('[DumpBox WebDAV] File MOVE rollback failed:', rollbackError.message); }
                throw Object.assign(new Error('WebDAV MOVE could not be completed on disk'), {
                  status: 500, code: 'MOVE_FAILED', cause: mirrorError
                });
              }
            } catch (error) {
              if (overwritten) {
                try {
                  // This is compensation for a failed MOVE. Restore the
                  // preexisting destination even if concurrent writes used
                  // the capacity released while it was temporarily trashed.
                  const restored = fileLifecycle.restoreOne(overwritten.id, uid, { quotaExempt: true });
                  if (!restored || restored.missing) throw new Error('Overwritten destination could not be restored');
                } catch (restoreError) {
                  console.error('[DumpBox WebDAV] MOVE overwrite rollback left destination in trash:', overwritten.id, restoreError.message);
                }
              }
              throw error;
            }
            req.app?.locals?.requestSmbSync?.();
            return res.status(overwritten ? 204 : 201).end();
          }

          const storedName = dbModule.uniqueStoredName(destName);
          const destRow = { user_id: uid, stored_name: storedName, storage_root: 'subtree', folder: destFolder };
          managedFiles.ensureRowParent(destRow);
          const destination = managedFiles.ownerPath(destRow, 'active');
          const copyBytes=Number(row.size||0);
          let reservation=null;
          let reservationConsumed=false;
          let copiedInfo=null;
          let overwritten=null;
          try {
            if (conflict && conflict.id !== row.id) {
              const trashed = fileLifecycle.trashOne(conflict.id, uid);
              if (!trashed || trashed.missing) throw Object.assign(new Error('Destination changed during WebDAV COPY'), { status: 409 });
              overwritten = conflict;
            }
            reservation=copyBytes>0?reserveUserQuota(db,uid,copyBytes,{operation:'webdav-copy'}):null;
            managedFiles.copyStoredFileOwned(row,{user_id:uid,stored_name:storedName,storage_root:'subtree',folder:destFolder});
            copiedInfo=fs.lstatSync(destination);
            const copyFileRecord=db.transaction(()=>{
              assertUnlocked(uid, [destPath], lockTokens);
              const current = db.prepare(`SELECT id,stored_name,folder,original_name,size,mime,trashed_at
                FROM files WHERE id=? AND user_id=?`).get(row.id, uid);
              if (!current || current.stored_name !== row.stored_name || current.folder !== row.folder ||
                  current.original_name !== row.original_name || Number(current.size) !== Number(row.size) ||
                  current.mime !== row.mime || current.trashed_at !== null) {
                throw Object.assign(new Error('Source file changed during WebDAV COPY'), { status: 409 });
              }
              if (!findFolder(destFolder, uid) || findFolder(destPath, uid) || fileAt(destFolder, destName, uid)) {
                throw Object.assign(new Error('Destination changed during WebDAV COPY'), { status: 412 });
              }
              const addRecord=()=>{
                assertUserQuota(db,uid,copyBytes);
                const inserted = db.prepare(`
                  INSERT INTO files (original_name, stored_name, size, mime, created_at, folder, user_id, storage_root)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                  destName, storedName, row.size, row.mime,
                  new Date().toISOString(), destFolder, uid, 'subtree'
                );
                db.prepare('UPDATE webdav_locks SET lock_null=0 WHERE user_id=? AND root_path=? AND lock_null=1').run(uid, destPath);
                return inserted;
              };
              const inserted = reservation?consumeQuotaReservation(db,reservation.id,uid,addRecord):addRecord();
              recordMutationAudit(req, 'webdav.copy', 'file', Number(inserted.lastInsertRowid));
              if (overwritten) recordMutationAudit(req, 'webdav.overwrite', 'file', overwritten.id);
              return inserted;
            });
            copyFileRecord.immediate();
            if(reservation)reservationConsumed=true;
          } catch (error) {
            try { unlinkIfSame(destination, copiedInfo); } catch (cleanupError) {
              console.error('[DumpBox WebDAV] COPY overwrite cleanup failed:', cleanupError.message);
            }
            if (overwritten) {
              try {
                // Roll back the overwrite before releasing the COPY
                // reservation in finally; do not let quota block recovery of
                // the user's prior destination.
                const restored = fileLifecycle.restoreOne(overwritten.id, uid, { quotaExempt: true });
                if (!restored || restored.missing) throw new Error('Overwritten destination could not be restored');
              } catch (restoreError) {
                console.error('[DumpBox WebDAV] COPY overwrite rollback left destination in trash:', overwritten.id, restoreError.message);
              }
            }
            throw error;
          } finally {
            if(reservation&&!reservationConsumed){
              try{releaseQuotaReservation(db,reservation.id,uid)}
              catch(error){console.error('[DumpBox WebDAV] COPY quota reservation cleanup failed:',error.message)}
            }
          }

          return res.status(overwritten ? 204 : 201).end();
        }

        res.set('Allow', 'OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK');
        return res.status(405).end();
      } catch (error) {
        console.error('[DumpBox WebDAV]', error.stack || error.message);
        if (!res.headersSent) res.status(error.status || 500).end();
        else res.destroy();
      }
    });

    return r;
  }

  return { router, createCredential, listCredentials, revokeCredential };
}

module.exports = { createWebDAV };
