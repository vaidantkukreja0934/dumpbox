'use strict';

const DEVICE_SCOPES = Object.freeze([
  'files:read', 'files:write', 'notes:read', 'notes:write',
  'shares:read', 'shares:manage', 'rooms:read', 'rooms:manage', 'upload-links:manage',
  'events:read', 'storage:read', 'storage:write', 'system:read', 'profile:read',
  'profile:write'
]);
const ALLOWED = new Set(DEVICE_SCOPES);
const LEGACY_DEVICE_SCOPES = Object.freeze(['files:read', 'files:write', 'profile:read']);

function normalizeDeviceScopes(input) {
  if (input === undefined) {
    throw Object.assign(new Error('Choose one or more device scopes'), { status: 400, code: 'DEVICE_SCOPES_REQUIRED' });
  }
  if (!Array.isArray(input) || input.length < 1 || input.length > DEVICE_SCOPES.length) {
    throw Object.assign(new Error('Choose one or more supported device scopes'), { status: 400, code: 'INVALID_DEVICE_SCOPES' });
  }
  const scopes = [...new Set(input)];
  if (scopes.length !== input.length || scopes.some(scope => typeof scope !== 'string' || !ALLOWED.has(scope))) {
    throw Object.assign(new Error('Device scopes contain an unsupported or duplicate permission'), { status: 400, code: 'INVALID_DEVICE_SCOPES' });
  }
  return scopes;
}

function safeScopes(value) {
  try {
    const scopes = JSON.parse(value || '[]');
    if (!Array.isArray(scopes)) return [];
    if (scopes.includes('user')) return [...LEGACY_DEVICE_SCOPES];
    return [...new Set(scopes.filter(scope => typeof scope === 'string' && ALLOWED.has(scope)))];
  } catch { return []; }
}

function requiredDeviceScope(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const pathname = String(req.path || '').replace(/\/+$/, '') || '/';
  const read = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const write = !read;
  if (/^\/api\/(?:v1\/)?admin(?:\/|$)/.test(pathname) || /^\/api\/(?:v1\/)?local-files(?:\/|$)/.test(pathname)) return null;
  if (/^\/api\/(?:v1\/)?(?:session|profile|users\/me)(?:\/|$)/.test(pathname)) {
    if (/\/(?:password|username)$/.test(pathname) || pathname === '/api/account/password') return null;
    if (/\/avatar$/.test(pathname) || pathname === '/api/profile/avatar') return 'profile:write';
    return 'profile:read';
  }
  if (/^\/api\/(?:v1\/)?devices(?:\/|$)/.test(pathname)) return null;
  if (/^\/api\/(?:v1\/)?sessions(?:\/|$)/.test(pathname)) return null; // Account-owner sessions only; device credentials excluded.
  if (pathname === '/api/account/password') return null;
  if (/^\/api\/v1\/uploads(?:\/|$)/.test(pathname)) return read ? 'files:read' : 'files:write';
  if (/^\/api\/(?:v1\/)?(?:files|folders|trash|search)(?:\/|$)/.test(pathname) || pathname === '/api/upload') {
    return read ? 'files:read' : 'files:write';
  }
  if (/^\/api\/(?:v1\/)?shares(?:\/|$)/.test(pathname)) return read ? 'shares:read' : 'shares:manage';
  if (/^\/api\/note-shares(?:\/|$)/.test(pathname) || /^\/api\/notes\/[^/]+\/(?:share|shares)$/.test(pathname)) return read ? 'shares:read' : 'shares:manage';
  if (pathname === '/api/v1/rooms') return read ? 'rooms:read' : 'rooms:manage';
  if (pathname === '/api/rooms/create' ||
      (/^\/api\/(?:v1\/)?rooms\/[^/]+(?:\/files\/[^/]+)?$/.test(pathname) && write)) return 'rooms:manage';
  if (/^\/api\/(?:v1\/)?(?:notes|notebooks|note-tags|note-templates|note-shares)(?:\/|$)/.test(pathname)) return read ? 'notes:read' : 'notes:write';
  if (/^\/api\/(?:v1\/)?upload-requests(?:\/|$)/.test(pathname)) return 'upload-links:manage';
  if (pathname === '/api/events' || pathname === '/api/v1/events') return 'events:read';
  if (pathname === '/api/system') return 'system:read';
  if (pathname === '/api/storage' || pathname === '/api/v1/storage' || pathname.startsWith('/api/v1/storage/')) {
    return write ? 'storage:write' : 'storage:read';
  }
  // Granular credentials cannot access routes without an explicit policy.
  return null;
}

function permitsDeviceRequest(scopes, req) {
  const required = requiredDeviceScope(req);
  return required !== null && scopes.includes(required);
}

module.exports = { DEVICE_SCOPES, LEGACY_DEVICE_SCOPES, normalizeDeviceScopes, safeScopes, requiredDeviceScope, permitsDeviceRequest };
