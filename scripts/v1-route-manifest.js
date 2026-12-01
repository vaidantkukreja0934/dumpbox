'use strict';

/**
 * v1 API route manifest — single source of truth for route-coverage.
 *
 * Each row declares a v1 route family:
 *   - id:      stable identifier (used in reports)
 *   - methods: HTTP methods (lowercase)
 *   - path:    v1 path with Express-style :param segments
 *   - auth:    'anon' (public), 'auth' (any authenticated user), or 'admin'
 *   - legacy:   { methods, path } of the equivalent legacy route, or null when
 *              the route is intentionally v1-only
 *   - v1Only:  true when no legacy equivalent exists by design
 *   - kind:    'json' (envelope-checked) or 'stream' (binary/bytes)
 *   - family:   resource family for reporting
 *   - coveredBy: existing dedicated test that already exercises behavior parity
 *               (informational)
 */

const AUTH = 'auth';
const ADMIN = 'admin';
const ANON = 'anon';

module.exports = [
  // ---- Meta / session / auth --------------------------------------------
  { id: 'meta', methods: ['get'], path: '/api/v1/meta', auth: ANON, legacy: null, v1Only: true, kind: 'json', family: 'meta', coveredBy: 'test-openapi-v1.js' },
  { id: 'session', methods: ['get'], path: '/api/v1/session', auth: ANON, legacy: { methods: ['get'], path: '/api/session' }, kind: 'json', family: 'session', coveredBy: null },
  { id: 'auth-login', methods: ['post'], path: '/api/v1/auth/login', auth: ANON, legacy: { methods: ['post'], path: '/api/login' }, kind: 'json', family: 'auth', coveredBy: null },
  { id: 'auth-register', methods: ['post'], path: '/api/v1/auth/register', auth: ANON, legacy: null, v1Only: true, kind: 'json', family: 'auth', coveredBy: null },
  { id: 'auth-logout', methods: ['post'], path: '/api/v1/auth/logout', auth: AUTH, legacy: { methods: ['post'], path: '/api/logout' }, kind: 'json', family: 'auth', coveredBy: null },

  // ---- Profile -----------------------------------------------------------
  { id: 'me-get', methods: ['get'], path: '/api/v1/users/me', auth: AUTH, legacy: { methods: ['get'], path: '/api/profile' }, kind: 'json', family: 'profile', coveredBy: null },
  { id: 'me-username', methods: ['patch'], path: '/api/v1/users/me/username', auth: AUTH, legacy: { methods: ['post'], path: '/api/profile/username' }, kind: 'json', family: 'profile', coveredBy: null },
  { id: 'me-password', methods: ['post'], path: '/api/v1/users/me/password', auth: AUTH, legacy: { methods: ['post'], path: '/api/profile/password' }, kind: 'json', family: 'profile', coveredBy: null },
  { id: 'me-avatar-put', methods: ['put'], path: '/api/v1/users/me/avatar', auth: AUTH, legacy: { methods: ['post'], path: '/api/profile/avatar' }, kind: 'json', family: 'profile', coveredBy: null },
  { id: 'me-avatar-delete', methods: ['delete'], path: '/api/v1/users/me/avatar', auth: AUTH, legacy: { methods: ['delete'], path: '/api/profile/avatar' }, kind: 'json', family: 'profile', coveredBy: null },

  // ---- Devices -----------------------------------------------------------
  { id: 'devices-list', methods: ['get'], path: '/api/v1/devices', auth: AUTH, legacy: { methods: ['get'], path: '/api/devices' }, kind: 'json', family: 'devices', coveredBy: null },
  { id: 'devices-create', methods: ['post'], path: '/api/v1/devices', auth: AUTH, legacy: { methods: ['post'], path: '/api/devices' }, kind: 'json', family: 'devices', coveredBy: null },
  { id: 'devices-delete', methods: ['delete'], path: '/api/v1/devices/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/devices/:id' }, kind: 'json', family: 'devices', coveredBy: null },
  { id: 'admin-devices-list', methods: ['get'], path: '/api/v1/admin/users/:userId/devices', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'devices', coveredBy: null },
  { id: 'admin-devices-delete', methods: ['delete'], path: '/api/v1/admin/users/:userId/devices/:id', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'devices', coveredBy: null },

  // ---- Sessions ----------------------------------------------------------
  { id: 'sessions-list', methods: ['get'], path: '/api/v1/sessions', auth: AUTH, legacy: { methods: ['get'], path: '/api/sessions' }, kind: 'json', family: 'sessions', coveredBy: null },
  { id: 'sessions-revoke', methods: ['delete'], path: '/api/v1/sessions/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/sessions/:id' }, kind: 'json', family: 'sessions', coveredBy: null },
  { id: 'admin-sessions-list', methods: ['get'], path: '/api/v1/admin/users/:id/sessions', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/users/:id/sessions' }, kind: 'json', family: 'sessions', coveredBy: null },
  { id: 'admin-sessions-revoke', methods: ['delete'], path: '/api/v1/admin/users/:id/sessions/:sid', auth: ADMIN, legacy: { methods: ['delete'], path: '/api/admin/users/:id/sessions/:sid' }, kind: 'json', family: 'sessions', coveredBy: null },

  // ---- Admin: overview / audit / users / jobs / settings -----------------
  { id: 'admin-audit', methods: ['get'], path: '/api/v1/admin/audit', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/audit' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-overview', methods: ['get'], path: '/api/v1/admin/overview', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/overview' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-users-list', methods: ['get'], path: '/api/v1/admin/users', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/users' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-user-get', methods: ['get'], path: '/api/v1/admin/users/:id', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-users-create', methods: ['post'], path: '/api/v1/admin/users', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/users' }, kind: 'json', family: 'admin', coveredBy: 'test-admin-password-reset.js' },
  { id: 'admin-user-patch', methods: ['patch'], path: '/api/v1/admin/users/:id', auth: ADMIN, legacy: { methods: ['patch'], path: '/api/admin/users/:id' }, kind: 'json', family: 'admin', coveredBy: 'test-admin-password-reset.js', parityStateful: true },
  { id: 'admin-users-delete', methods: ['delete'], path: '/api/v1/admin/users/:id', auth: ADMIN, legacy: { methods: ['delete'], path: '/api/admin/users/:id' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-jobs-list', methods: ['get'], path: '/api/v1/admin/jobs', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/jobs' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-job-get', methods: ['get'], path: '/api/v1/admin/jobs/:id', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/jobs/:id' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-job-cancel', methods: ['post'], path: '/api/v1/admin/jobs/:id/cancel', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/jobs/:id/cancel' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-settings-get', methods: ['get'], path: '/api/v1/admin/settings/features', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/settings' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-settings-patch', methods: ['patch'], path: '/api/v1/admin/settings/features', auth: ADMIN, legacy: { methods: ['patch'], path: '/api/admin/settings/features' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-runtime', methods: ['get'], path: '/api/v1/admin/runtime', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/runtime' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-runtime-logs', methods: ['get'], path: '/api/v1/admin/runtime/logs', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/runtime/logs' }, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-server-start', methods: ['post'], path: '/api/v1/admin/server/start', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'admin', coveredBy: null },
  { id: 'admin-server-stop', methods: ['post'], path: '/api/v1/admin/server/stop', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'admin', coveredBy: null },

  // ---- Admin: storage + migration + backup/restore -----------------------
  { id: 'admin-storage-capabilities', methods: ['get'], path: '/api/v1/admin/storage/capabilities', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/storage/capabilities' }, kind: 'json', family: 'storage', coveredBy: null },
  { id: 'admin-project-ids', methods: ['put'], path: '/api/v1/admin/storage/project-ids/:userId', auth: ADMIN, legacy: { methods: ['put'], path: '/api/admin/storage/project-ids/:userId' }, kind: 'json', family: 'storage', coveredBy: null },
  { id: 'migration-status', methods: ['get'], path: '/api/v1/admin/storage/migration/status', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/storage/migration/status' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js' },
  { id: 'migration-history', methods: ['get'], path: '/api/v1/admin/storage/migration/history', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/storage/migration/history' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js' },
  { id: 'migration-inventory', methods: ['post'], path: '/api/v1/admin/storage/migration/inventory', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/storage/migration/inventory' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js' },
  { id: 'migration-copy', methods: ['post'], path: '/api/v1/admin/storage/migration/copy', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/storage/migration/copy' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js', parityStateful: true },
  { id: 'migration-verify', methods: ['post'], path: '/api/v1/admin/storage/migration/verify', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/storage/migration/verify' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js' },
  { id: 'migration-cutover', methods: ['post'], path: '/api/v1/admin/storage/migration/cutover', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/storage/migration/cutover' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js' },
  { id: 'migration-rollback', methods: ['post'], path: '/api/v1/admin/storage/migration/rollback', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/storage/migration/rollback' }, kind: 'json', family: 'migration', coveredBy: 'test-migration-admin-api.js' },
  { id: 'admin-backup', methods: ['get'], path: '/api/v1/admin/backup', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/backup' }, kind: 'stream', family: 'backup', coveredBy: 'test-backup-restore-drill.js' },
  { id: 'admin-restore', methods: ['post'], path: '/api/v1/admin/restore', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/restore' }, kind: 'json', family: 'backup', coveredBy: 'test-backup-restore-drill.js' },

  // ---- Files ------------------------------------------------------------
  { id: 'files-list', methods: ['get'], path: '/api/v1/files', auth: AUTH, legacy: { methods: ['get'], path: '/api/files' }, kind: 'json', family: 'files', coveredBy: null },
  { id: 'files-upload', methods: ['post'], path: '/api/v1/files', auth: AUTH, legacy: { methods: ['post'], path: '/api/upload' }, kind: 'json', family: 'files', coveredBy: null },
  { id: 'file-get', methods: ['get'], path: '/api/v1/files/:id', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'files', coveredBy: null },
  { id: 'file-content', methods: ['get'], path: '/api/v1/files/:id/content', auth: AUTH, legacy: { methods: ['get'], path: '/api/files/:id/download' }, kind: 'stream', family: 'files', coveredBy: 'test-permission-acl.js' },
  { id: 'file-preview', methods: ['get'], path: '/api/v1/files/:id/preview', auth: AUTH, legacy: { methods: ['get'], path: '/api/files/:id/preview' }, kind: 'stream', family: 'files', coveredBy: 'test-permission-acl.js' },
  { id: 'file-rename', methods: ['post'], path: '/api/v1/files/:id/rename', auth: AUTH, legacy: { methods: ['post'], path: '/api/files/:id/rename' }, kind: 'json', family: 'files', coveredBy: null },
  { id: 'file-move', methods: ['post'], path: '/api/v1/files/:id/move', auth: AUTH, legacy: { methods: ['post'], path: '/api/files/:id/move' }, kind: 'json', family: 'files', coveredBy: null },
  { id: 'file-copy', methods: ['post'], path: '/api/v1/files/:id/copy', auth: AUTH, legacy: { methods: ['post'], path: '/api/files/:id/copy' }, kind: 'json', family: 'files', coveredBy: null },
  { id: 'file-trash', methods: ['post'], path: '/api/v1/files/:id/trash', auth: AUTH, legacy: { methods: ['post'], path: '/api/files/:id/trash' }, kind: 'json', family: 'files', coveredBy: null },
  { id: 'files-zip', methods: ['post'], path: '/api/v1/files/zip', auth: AUTH, legacy: { methods: ['post'], path: '/api/files/zip' }, kind: 'stream', family: 'files', coveredBy: null },

  // ---- Resumable uploads (v1-only) --------------------------------------
  { id: 'uploads-create', methods: ['post'], path: '/api/v1/uploads', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'uploads', coveredBy: null },
  { id: 'uploads-get', methods: ['get'], path: '/api/v1/uploads/:id', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'uploads', coveredBy: null },
  { id: 'uploads-part', methods: ['put'], path: '/api/v1/uploads/:id/parts/:n', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'uploads', coveredBy: null },
  { id: 'uploads-complete', methods: ['post'], path: '/api/v1/uploads/:id/complete', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'uploads', coveredBy: null },
  { id: 'uploads-delete', methods: ['delete'], path: '/api/v1/uploads/:id', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'uploads', coveredBy: null },

  // ---- Folders ----------------------------------------------------------
  { id: 'folders-list', methods: ['get'], path: '/api/v1/folders', auth: AUTH, legacy: { methods: ['get'], path: '/api/folders' }, kind: 'json', family: 'folders', coveredBy: null },
  { id: 'folders-create', methods: ['post'], path: '/api/v1/folders', auth: AUTH, legacy: { methods: ['post'], path: '/api/folders' }, kind: 'json', family: 'folders', coveredBy: null },
  { id: 'folder-trash', methods: ['post'], path: '/api/v1/folders/:id/trash', auth: AUTH, legacy: { methods: ['post'], path: '/api/folders/:id/trash' }, kind: 'json', family: 'folders', coveredBy: null },
  { id: 'folder-rename', methods: ['post'], path: '/api/v1/folders/:id/rename', auth: AUTH, legacy: { methods: ['post'], path: '/api/folders/:id/rename' }, kind: 'json', family: 'folders', coveredBy: null },
  { id: 'folder-move', methods: ['post'], path: '/api/v1/folders/:id/move', auth: AUTH, legacy: { methods: ['post'], path: '/api/folders/:id/move' }, kind: 'json', family: 'folders', coveredBy: null },
  { id: 'folder-copy', methods: ['post'], path: '/api/v1/folders/:id/copy', auth: AUTH, legacy: { methods: ['post'], path: '/api/folders/:id/copy' }, kind: 'json', family: 'folders', coveredBy: null },
  { id: 'folder-delete', methods: ['delete'], path: '/api/v1/folders/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/folders/:id' }, kind: 'json', family: 'folders', coveredBy: null },

  // ---- Trash ------------------------------------------------------------
  { id: 'trash-list', methods: ['get'], path: '/api/v1/trash', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'trash', coveredBy: null },
  { id: 'trash-folders-list', methods: ['get'], path: '/api/v1/trash/folders', auth: AUTH, legacy: { methods: ['get'], path: '/api/trash/folders' }, kind: 'json', family: 'trash', coveredBy: null },
  { id: 'trash-folder-restore', methods: ['post'], path: '/api/v1/trash/folders/:id/restore', auth: AUTH, legacy: { methods: ['post'], path: '/api/trash/folders/:id/restore' }, kind: 'json', family: 'trash', coveredBy: null },
  { id: 'trash-file-restore', methods: ['post'], path: '/api/v1/trash/:id/restore', auth: AUTH, legacy: { methods: ['post'], path: '/api/files/:id/restore' }, kind: 'json', family: 'trash', coveredBy: null },
  { id: 'trash-file-delete', methods: ['delete'], path: '/api/v1/trash/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/files/:id' }, kind: 'json', family: 'trash', coveredBy: null },
  { id: 'trash-empty', methods: ['delete'], path: '/api/v1/trash', auth: AUTH, legacy: { methods: ['post'], path: '/api/trash/empty' }, kind: 'json', family: 'trash', coveredBy: null },

  // ---- Shares -----------------------------------------------------------
  { id: 'shares-list', methods: ['get'], path: '/api/v1/shares', auth: AUTH, legacy: { methods: ['get'], path: '/api/shares' }, kind: 'json', family: 'shares', coveredBy: null },
  { id: 'shares-create', methods: ['post'], path: '/api/v1/shares', auth: AUTH, legacy: { methods: ['post'], path: '/api/shares' }, kind: 'json', family: 'shares', coveredBy: 'test-permission-acl.js' },
  { id: 'shares-revoke', methods: ['delete'], path: '/api/v1/shares/:token', auth: AUTH, legacy: { methods: ['delete'], path: '/api/shares/:id' }, kind: 'json', family: 'shares', coveredBy: null },
  { id: 'public-share-get', methods: ['get'], path: '/api/v1/public/shares/:token', auth: ANON, legacy: { methods: ['get'], path: '/api/public/share/:token' }, kind: 'json', family: 'shares', coveredBy: null },
  { id: 'public-share-download', methods: ['get', 'post'], path: '/api/v1/public/shares/:token/download', auth: ANON, legacy: { methods: ['get', 'post'], path: '/api/public/share/:token/download' }, kind: 'stream', family: 'shares', coveredBy: null },
  { id: 'public-share-content', methods: ['get', 'post'], path: '/api/v1/public/shares/:token/content', auth: ANON, legacy: { methods: ['get', 'post'], path: '/api/public/share/:token/download' }, kind: 'stream', family: 'shares', coveredBy: null },
  { id: 'public-share-preview', methods: ['get', 'post'], path: '/api/v1/public/shares/:token/preview', auth: ANON, legacy: { methods: ['get', 'post'], path: '/api/public/share/:token/preview' }, kind: 'stream', family: 'shares', coveredBy: null },

  // ---- Rooms ------------------------------------------------------------
  { id: 'rooms-create', methods: ['post'], path: '/api/v1/rooms', auth: AUTH, legacy: { methods: ['post'], path: '/api/rooms/create' }, kind: 'json', family: 'rooms', coveredBy: null },
  { id: 'rooms-list', methods: ['get'], path: '/api/v1/rooms', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'rooms', coveredBy: null },
  { id: 'room-public-get', methods: ['get'], path: '/api/v1/rooms/:code', auth: ANON, legacy: { methods: ['get'], path: '/api/rooms/:code' }, kind: 'json', family: 'rooms', coveredBy: null },
  { id: 'room-upload', methods: ['post'], path: '/api/v1/rooms/:code/upload', auth: ANON, legacy: { methods: ['post'], path: '/api/rooms/:code/upload' }, kind: 'json', family: 'rooms', coveredBy: null },
  { id: 'room-download', methods: ['get'], path: '/api/v1/rooms/:code/files/:id/download', auth: ANON, legacy: { methods: ['get'], path: '/api/rooms/:code/files/:id/download' }, kind: 'stream', family: 'rooms', coveredBy: null },
  { id: 'room-preview', methods: ['get'], path: '/api/v1/rooms/:code/files/:id/preview', auth: ANON, legacy: { methods: ['get'], path: '/api/rooms/:code/files/:id/preview' }, kind: 'stream', family: 'rooms', coveredBy: null },
  { id: 'room-delete', adapter: true, methods: ['delete'], path: '/api/v1/rooms/:code', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'rooms', coveredBy: null },
  { id: 'room-file-delete', adapter: true, methods: ['delete'], path: '/api/v1/rooms/:code/files/:id', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'rooms', coveredBy: null },

  // ---- Upload requests --------------------------------------------------
  { id: 'upload-requests-list', methods: ['get'], path: '/api/v1/upload-requests', auth: AUTH, legacy: { methods: ['get'], path: '/api/upload-requests' }, kind: 'json', family: 'upload-requests', coveredBy: null },
  { id: 'upload-requests-create', methods: ['post'], path: '/api/v1/upload-requests', auth: AUTH, legacy: { methods: ['post'], path: '/api/upload-requests' }, kind: 'json', family: 'upload-requests', coveredBy: null },
  { id: 'upload-requests-revoke', methods: ['delete'], path: '/api/v1/upload-requests/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/upload-requests/:id' }, kind: 'json', family: 'upload-requests', coveredBy: null },
  { id: 'public-upload-request-get', adapter: true, methods: ['get'], path: '/api/v1/public/upload-requests/:token', auth: ANON, legacy: { methods: ['get'], path: '/api/public/upload-requests/:token' }, kind: 'json', family: 'upload-requests', coveredBy: null },
  { id: 'public-upload-request-files', adapter: true, methods: ['post'], path: '/api/v1/public/upload-requests/:token/files', auth: ANON, legacy: { methods: ['post'], path: '/api/public/upload-requests/:token/files' }, kind: 'json', family: 'upload-requests', coveredBy: null },

  // ---- LocalDrop --------------------------------------------------------
  { id: 'localdrop-config', adapter: true, methods: ['get'], path: '/api/v1/local/config', auth: AUTH, legacy: { methods: ['get'], path: '/api/local/config' }, kind: 'json', family: 'localdrop', coveredBy: null },
  { id: 'localdrop-create', adapter: true, methods: ['post'], path: '/api/v1/local/create', auth: AUTH, legacy: { methods: ['post'], path: '/api/local/create' }, kind: 'json', family: 'localdrop', coveredBy: null },
  { id: 'localdrop-join', adapter: true, methods: ['post'], path: '/api/v1/local/join', auth: AUTH, legacy: { methods: ['post'], path: '/api/local/join' }, kind: 'json', family: 'localdrop', coveredBy: null },
  { id: 'localdrop-signal', adapter: true, methods: ['post'], path: '/api/v1/local/signal', auth: AUTH, legacy: { methods: ['post'], path: '/api/local/signal' }, kind: 'json', family: 'localdrop', coveredBy: null },
  { id: 'localdrop-poll', adapter: true, methods: ['get'], path: '/api/v1/local/poll', auth: AUTH, legacy: { methods: ['get'], path: '/api/local/poll' }, kind: 'json', family: 'localdrop', coveredBy: null },
  { id: 'localdrop-leave', adapter: true, methods: ['post'], path: '/api/v1/local/leave', auth: AUTH, legacy: { methods: ['post'], path: '/api/local/leave' }, kind: 'json', family: 'localdrop', coveredBy: null },

  // ---- WebDAV credentials ----------------------------------------------
  { id: 'webdav-creds-list', methods: ['get'], path: '/api/v1/webdav/credentials', auth: AUTH, legacy: { methods: ['get'], path: '/api/webdav/credentials' }, kind: 'json', family: 'webdav', coveredBy: null },
  { id: 'webdav-creds-create', methods: ['post'], path: '/api/v1/webdav/credentials', auth: AUTH, legacy: { methods: ['post'], path: '/api/webdav/credentials' }, kind: 'json', family: 'webdav', coveredBy: null },
  { id: 'webdav-creds-revoke', methods: ['delete'], path: '/api/v1/webdav/credentials/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/webdav/credentials/:id' }, kind: 'json', family: 'webdav', coveredBy: null },

  // ---- Notes ------------------------------------------------------------
  { id: 'notes-list', adapter: true, methods: ['get', 'post'], path: '/api/v1/notes', auth: AUTH, legacy: { methods: ['get', 'post'], path: '/api/notes' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notes-meta', adapter: true, methods: ['get'], path: '/api/v1/notes/meta', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/meta' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notes-templates', adapter: true, methods: ['get'], path: '/api/v1/notes/templates', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/templates' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notes-titles', adapter: true, methods: ['get'], path: '/api/v1/notes/titles', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/titles' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notes-resolve', adapter: true, methods: ['get'], path: '/api/v1/notes/resolve', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/resolve' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notes-daily', adapter: true, methods: ['post'], path: '/api/v1/notes/daily', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/daily' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notes-trash-empty', adapter: true, methods: ['post'], path: '/api/v1/notes/trash/empty', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/trash/empty' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-get', adapter: true, methods: ['get', 'put', 'delete'], path: '/api/v1/notes/:id', auth: AUTH, legacy: { methods: ['get', 'put', 'delete'], path: '/api/notes/:id' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-restore', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/restore', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/restore' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-pin', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/pin', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/pin' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-favorite', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/favorite', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/favorite' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-archive', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/archive', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/archive' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-move', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/move', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/move' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-duplicate', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/duplicate', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/duplicate' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-tags', adapter: true, methods: ['put'], path: '/api/v1/notes/:id/tags', auth: AUTH, legacy: { methods: ['put'], path: '/api/notes/:id/tags' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-backlinks', adapter: true, methods: ['get'], path: '/api/v1/notes/:id/backlinks', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/:id/backlinks' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-versions', adapter: true, methods: ['get'], path: '/api/v1/notes/:id/versions', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/:id/versions' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-version-get', adapter: true, methods: ['get'], path: '/api/v1/notes/:id/versions/:vid', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/:id/versions/:vid' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-version-restore', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/versions/:vid/restore', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/versions/:vid/restore' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-attachments-list', adapter: true, methods: ['get'], path: '/api/v1/notes/:id/attachments', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/:id/attachments' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-attachments-create', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/attachments', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/attachments' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-attachments-delete', adapter: true, methods: ['delete'], path: '/api/v1/notes/:id/attachments/:fileId', auth: AUTH, legacy: { methods: ['delete'], path: '/api/notes/:id/attachments/:fileId' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-upload', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/upload', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/upload' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-share', adapter: true, methods: ['post'], path: '/api/v1/notes/:id/share', auth: AUTH, legacy: { methods: ['post'], path: '/api/notes/:id/share' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-shares-list', adapter: true, methods: ['get'], path: '/api/v1/notes/:id/shares', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/:id/shares' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-share-patch', adapter: true, methods: ['patch'], path: '/api/v1/note-shares/:token', auth: AUTH, legacy: { methods: ['patch'], path: '/api/note-shares/:token' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-share-delete', adapter: true, methods: ['delete'], path: '/api/v1/note-shares/:token', auth: AUTH, legacy: { methods: ['delete'], path: '/api/note-shares/:token' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notebooks-list', adapter: true, methods: ['get', 'post'], path: '/api/v1/notebooks', auth: AUTH, legacy: { methods: ['get', 'post'], path: '/api/notebooks' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notebook-patch', adapter: true, methods: ['patch'], path: '/api/v1/notebooks/:id', auth: AUTH, legacy: { methods: ['patch'], path: '/api/notebooks/:id' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'notebook-delete', adapter: true, methods: ['delete'], path: '/api/v1/notebooks/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/notebooks/:id' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-tags-list', adapter: true, methods: ['get', 'post'], path: '/api/v1/note-tags', auth: AUTH, legacy: { methods: ['get', 'post'], path: '/api/note-tags' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-tag-patch', adapter: true, methods: ['patch'], path: '/api/v1/note-tags/:id', auth: AUTH, legacy: { methods: ['patch'], path: '/api/note-tags/:id' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-tag-delete', adapter: true, methods: ['delete'], path: '/api/v1/note-tags/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/note-tags/:id' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-templates-create', adapter: true, methods: ['post'], path: '/api/v1/note-templates', auth: AUTH, legacy: { methods: ['post'], path: '/api/note-templates' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-templates-delete', adapter: true, methods: ['delete'], path: '/api/v1/note-templates/:id', auth: AUTH, legacy: { methods: ['delete'], path: '/api/note-templates/:id' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'note-export', adapter: true, methods: ['get'], path: '/api/v1/notes/:id/export', auth: AUTH, legacy: { methods: ['get'], path: '/api/notes/:id/export' }, kind: 'stream', family: 'notes', coveredBy: null },

  // ---- Public notes -----------------------------------------------------
  { id: 'public-note-get', adapter: true, methods: ['get'], path: '/api/v1/public/note/:token', auth: ANON, legacy: { methods: ['get'], path: '/api/public/note/:token' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'public-note-open', adapter: true, methods: ['post'], path: '/api/v1/public/note/:token/open', auth: ANON, legacy: { methods: ['post'], path: '/api/public/note/:token/open' }, kind: 'json', family: 'notes', coveredBy: null },
  { id: 'public-note-file', adapter: true, methods: ['get'], path: '/api/v1/public/note/:token/file/:fileId', auth: ANON, legacy: { methods: ['get'], path: '/api/public/note/:token/file/:fileId' }, kind: 'stream', family: 'notes', coveredBy: null },
  { id: 'public-note-export', adapter: true, methods: ['get'], path: '/api/v1/public/note/:token/export/:format', auth: ANON, legacy: { methods: ['get'], path: '/api/public/note/:token/export/:format' }, kind: 'stream', family: 'notes', coveredBy: null },

  // ---- Local files ------------------------------------------------------
  { id: 'local-files-roots', adapter: true, methods: ['get'], path: '/api/v1/local-files/roots', auth: AUTH, legacy: { methods: ['get'], path: '/api/local-files/roots' }, kind: 'json', family: 'local-files', coveredBy: null },
  { id: 'local-files-browse', adapter: true, methods: ['get'], path: '/api/v1/local-files/browse', auth: AUTH, legacy: { methods: ['get'], path: '/api/local-files/browse' }, kind: 'json', family: 'local-files', coveredBy: null },
  { id: 'local-files-import', adapter: true, methods: ['post'], path: '/api/v1/local-files/import', auth: AUTH, legacy: { methods: ['post'], path: '/api/local-files/import' }, kind: 'json', family: 'local-files', coveredBy: 'test-permission-acl.js' },

  // ---- Storage / search (v1-only) --------------------------------------
  { id: 'storage-summary', methods: ['get'], path: '/api/v1/storage', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'storage', coveredBy: null },
  { id: 'storage-capabilities', methods: ['get'], path: '/api/v1/storage/capabilities', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'storage', coveredBy: null },
  { id: 'search', methods: ['get'], path: '/api/v1/search', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'search', coveredBy: null },

  // ---- Native connection (v1-only) --------------------------------------
  { id: 'native-meta', methods: ['get'], path: '/api/v1/native/meta', auth: ANON, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: 'test-native-auth.js' },
  { id: 'native-login', methods: ['post'], path: '/api/v1/native/login', auth: ANON, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: 'test-native-auth.js' },
  { id: 'native-refresh', methods: ['post'], path: '/api/v1/native/refresh', auth: ANON, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: 'test-native-auth.js' },
  { id: 'native-logout', methods: ['post'], path: '/api/v1/native/logout', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: 'test-native-auth.js' },
  { id: 'native-sessions', methods: ['get'], path: '/api/v1/native/sessions', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: 'test-native-auth.js' },
  { id: 'native-session-revoke', methods: ['delete'], path: '/api/v1/native/sessions/:id', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: 'test-native-auth.js' },
  { id: 'admin-native-sessions-list', methods: ['get'], path: '/api/v1/admin/users/:userId/native-sessions', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: null },
  { id: 'admin-native-session-revoke', methods: ['delete'], path: '/api/v1/admin/users/:userId/native-sessions/:id', auth: ADMIN, legacy: null, v1Only: true, kind: 'json', family: 'native', coveredBy: null },

  // ---- Realtime events (v1-only SSE) ------------------------------------
  { id: 'events', methods: ['get'], path: '/api/v1/events', auth: AUTH, legacy: null, v1Only: true, kind: 'stream', family: 'events', coveredBy: null },

  // ---- SMB admin (v1 + legacy aliases) ----------------------------------
  { id: 'smb-status', methods: ['get'], path: '/api/v1/admin/smb/status', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/smb/status' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-config', methods: ['put'], path: '/api/v1/admin/smb/config', auth: ADMIN, legacy: { methods: ['put'], path: '/api/admin/smb/config' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-users-put', methods: ['put'], path: '/api/v1/admin/smb/users', auth: ADMIN, legacy: { methods: ['put'], path: '/api/admin/smb/users' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-users-delete', methods: ['delete'], path: '/api/v1/admin/smb/users/:username', auth: ADMIN, legacy: { methods: ['delete'], path: '/api/admin/smb/users/:username' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-users-password', methods: ['post'], path: '/api/v1/admin/smb/users/:username/password', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/smb/users/:username/password' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-conf-preview', methods: ['get'], path: '/api/v1/admin/smb/conf-preview', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/smb/conf-preview' }, kind: 'json', family: 'smb', coveredBy: null },
  { id: 'smb-folders', methods: ['get'], path: '/api/v1/admin/smb/folders', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/smb/folders' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-health', methods: ['get'], path: '/api/v1/admin/smb/health', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/smb/health' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-service', methods: ['post'], path: '/api/v1/admin/smb/service', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/smb/service' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-service-control.js' },
  { id: 'smb-provision', methods: ['post'], path: '/api/v1/admin/smb/provision', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/smb/provision' }, kind: 'json', family: 'smb', coveredBy: 'test-app-integration.js' },
  { id: 'smb-enable-plan', methods: ['get'], path: '/api/v1/admin/smb/enable-plan', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/smb/enable-plan' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-enable.js' },
  { id: 'smb-enable', methods: ['post'], path: '/api/v1/admin/smb/enable', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/smb/enable' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-enable.js' },
  { id: 'smb-disable', methods: ['post'], path: '/api/v1/admin/smb/disable', auth: ADMIN, legacy: { methods: ['post'], path: '/api/admin/smb/disable' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-enable.js' },
  { id: 'smb-enable-status', methods: ['get'], path: '/api/v1/admin/smb/enable-status', auth: ADMIN, legacy: { methods: ['get'], path: '/api/admin/smb/enable-status' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'smb-onboarding', methods: ['put'], path: '/api/v1/admin/smb/onboarding', auth: ADMIN, legacy: { methods: ['put'], path: '/api/admin/smb/onboarding' }, kind: 'json', family: 'smb', coveredBy: 'test-smb-admin.js' },
  { id: 'fanotify-health', methods: ['get'], path: '/api/v1/admin/fanotify/health', auth: ADMIN, legacy: null, kind: 'json', family: 'fanotify', v1Only: true, coveredBy: 'test-app-integration.js' },

  // ---- Appearance / font sync (v1 + legacy aliases, intentionally v1-only in manifest) ---
  { id: 'appearance-get', methods: ['get'], path: '/api/v1/appearance', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'appearance', coveredBy: 'test-appearance-sync.js' },
  { id: 'appearance-put', methods: ['put'], path: '/api/v1/appearance', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'appearance', coveredBy: 'test-appearance-sync.js' },
  { id: 'appearance-fonts-list', methods: ['get'], path: '/api/v1/appearance/fonts', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'appearance', coveredBy: 'test-appearance-sync.js' },
  { id: 'appearance-fonts-upload', methods: ['post'], path: '/api/v1/appearance/fonts', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'appearance', coveredBy: 'test-appearance-sync.js' },
  { id: 'appearance-fonts-file', methods: ['get'], path: '/api/v1/appearance/fonts/:id/file', auth: AUTH, legacy: null, v1Only: true, kind: 'stream', family: 'appearance', coveredBy: 'test-appearance-sync.js' },
  { id: 'appearance-fonts-delete', methods: ['delete'], path: '/api/v1/appearance/fonts/:id', auth: AUTH, legacy: null, v1Only: true, kind: 'json', family: 'appearance', coveredBy: 'test-appearance-sync.js' },
];
