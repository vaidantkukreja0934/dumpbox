'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const planPath = path.join(root, 'docs/API-V1-PLAN.md');
const outputPath = path.join(root, 'docs/openapi-v1.json');
const plan = fs.readFileSync(planPath, 'utf8');
const start = plan.indexOf('### Implemented native v1 routes');
const end = plan.indexOf('\nLimits are', start);
if (start < 0 || end < 0) throw new Error('Could not find the native v1 route inventory in API-V1-PLAN.md');

const methodSet = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const operations = new Map();
const methodPattern = /^([A-Z/|]+)\s+(.+)$/;
const routeRows = plan.slice(start, end).split('\n').filter(line => line.startsWith('| `'));
let parsedGroups = 0;

function splitTableColumns(line) {
  const columns = [];
  let value = '', inCode = false;
  for (const character of line) {
    if (character === '`') inCode = !inCode;
    if (character === '|' && !inCode) { columns.push(value); value = ''; }
    else value += character;
  }
  columns.push(value);
  return columns;
}

function normalizePath(value) {
  let route = value.trim().replace(/\?.*$/, '');
  route = route.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, '{$1}');
  return route;
}

function expandPath(route) {
  const match = /\{([^{}]*,[^{}]*)\}/.exec(route);
  if (!match) return [route];
  const values = match[1].split(',').map(value => value.trim()).filter(Boolean);
  if (!values.length) return [route];
  return values.flatMap(value => expandPath(route.slice(0, match.index) + value + route.slice(match.index + match[0].length)));
}

function securityFor(route, method, auth) {
  // The LocalDrop service deliberately uses a separate Authorization scheme
  // from account device tokens. Its public bootstrap routes issue that token;
  // only the peer exchange routes accept it.
  if (route.startsWith('/api/v1/local/')) {
    if (/\/(?:signal|poll|leave)$/.test(route)) return [{ LocalDropPeer: [] }];
    return [];
  }
  if (/optional session or device bearer/i.test(auth)) {
    return [{}, { BrowserSession: [] }, { DeviceBearer: [] }];
  }
  if (/^Public\b/i.test(auth)) return [];
  if (/peer bearer/i.test(auth)) return [{ LocalDropPeer: [] }];
  if (/^(?:user|owner)\b/i.test(auth) || /user\s*\/\s*device|user or device|device bearer/i.test(auth)) {
    // OpenAPI's security array is OR: either a cookie session or scoped token.
    return [{ BrowserSession: [] }, { DeviceBearer: [] }];
  }
  return [{ BrowserSession: [] }];
}

function responseForStatus(status, description) {
  if (status === '416') return { description };
  const response = { description, content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } };
  if (status === '429' || status === '503') response.headers = {
    'Retry-After': { description: 'Seconds before retrying, when supplied.', schema: { type: 'integer', minimum: 0 } }
  };
  return response;
}

const createdRouteKeys = new Set([
  'post /auth/register', 'post /devices', 'post /admin/users', 'post /files', 'post /files/{id}/copy',
  'post /folders', 'post /shares', 'post /rooms', 'post /upload-requests', 'post /uploads'
]);
const acceptedRouteKeys = new Set([
  'post /admin/restore', 'post /admin/server/start', 'post /admin/server/stop'
]);
const rangedResponseKeys = new Set([
  'get /files/{id}/content', 'head /files/{id}/content',
  'get /files/{id}/preview', 'head /files/{id}/preview',
]);
const binaryResponseTypes = new Map([
  ['get /admin/backup', 'application/zip'],
  ['post /files/zip', 'application/zip'],
  ['get /files/{id}/content', 'application/octet-stream'],
  ['get /files/{id}/preview', 'application/octet-stream'],
  ['get /public/note/{token}/file/{fileId}', 'application/octet-stream'],
  ['get /public/note/{token}/export/{format}', 'application/octet-stream'],
  ['get /rooms/{code}/files/{id}/download', 'application/octet-stream'],
  ['get /rooms/{code}/files/{id}/preview', 'application/octet-stream'],
  ['get /public/shares/{token}/preview', 'application/octet-stream'],
  ['get /public/shares/{token}/download', 'application/octet-stream'],
  ['get /public/shares/{token}/content', 'application/octet-stream']
]);

function successfulStatuses(route, method) {
  const bareRoute = route.replace(/^\/api\/v1/, '');
  const key = `${method} ${bareRoute}`;
  if (acceptedRouteKeys.has(key)) return ['202'];
  if (key === 'post /admin/jobs/{id}/cancel') return ['200', '202'];
  const statuses = [createdRouteKeys.has(key) ? '201' : '200'];
  if (rangedResponseKeys.has(key)) statuses.push('206');
  return statuses;
}

function documentedErrorStatuses(route, method, contract) {
  const text = `${route} ${method} ${contract}`.toLowerCase();
  const statuses = new Map();
  const add = (status, description) => statuses.set(status, description);
  if (/\b409\b|conflict|already exists|destination.*(?:exists|occupied)|state changed/.test(text)) {
    add('409', 'The operation conflicts with current resource state.');
  }
  if (/\b410\b|expired|revoked|no longer available|gone/.test(text)) {
    add('410', 'The requested resource or token has expired or is no longer available.');
  }
  if (/\b412\b|precondition|if-match|if-none-match|etag/.test(text)) {
    add('412', 'A request precondition failed.');
  }
  if (/\b413\b|quota|too large|upload limit|size limit/.test(text)) {
    add('413', 'The request exceeds a configured upload or quota limit.');
  }
  if (/\b416\b|byte.range|range support/.test(text)) {
    add('416', 'The requested byte range is not satisfiable.');
  }
  if (/\b423\b|lock token|locked resource|webdav.*lock/.test(text)) {
    add('423', 'The resource is locked and the request did not supply all required lock tokens.');
  }
  if (/\b429\b|rate.limit|throttl|attempt budget|request budget/.test(text)) {
    add('429', 'A rate limit has been reached; honor Retry-After when present.');
  }
  if (/\b501\b|unsupported/.test(text)) {
    add('501', 'The selected host adapter does not support this operation.');
  }
  if (/\b507\b|free space|storage capacity|disk space/.test(text)) {
    add('507', 'The server cannot safely stage or store the requested content.');
  }
  if (/\b503\b|audit|unavailable|temporarily|storage|service/.test(text)) {
    add('503', 'A required service, storage provider, audit write or feature is temporarily unavailable.');
  }
  return statuses;
}

const typedJsonBodies = {
  'post /auth/register': { required: ['username', 'password'], properties: { username: { type: 'string', minLength: 3, maxLength: 32 }, password: { type: 'string', minLength: 8, maxLength: 1024 } } },
  'post /auth/login': { required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } },
  'post /uploads': { required: ['name', 'size'], properties: { name: { type: 'string', minLength: 1, maxLength: 255 }, folder: { type: 'string' }, size: { type: 'integer', minimum: 0 }, mime: { type: ['string', 'null'], maxLength: 255 } } },
  'post /uploads/{id}/complete': { properties: { hash: { type: 'string', pattern: '^(sha256:)?[a-fA-F0-9]{64}$' } } },
  'patch /users/me/username': { required: ['username', 'currentPassword'], properties: { username: { type: 'string', minLength: 3, maxLength: 32 }, currentPassword: { type: 'string', maxLength: 1024 } } },
  'post /users/me/password': { required: ['currentPassword', 'newPassword'], properties: { currentPassword: { type: 'string', maxLength: 1024 }, newPassword: { type: 'string', minLength: 8, maxLength: 1024 } } },
  'put /users/me/avatar': { required: ['avatar'], properties: { avatar: { type: 'string', description: 'Supported PNG, JPEG or WebP data URI.' } } },
  'post /devices': { required: ['name', 'scopes'], properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, scopes: { type: 'array', minItems: 1, items: { type: 'string' } } } },
  'post /files/zip': { properties: { files: { type: 'array', maxItems: 100, items: { type: 'integer', minimum: 1 } }, folders: { type: 'array', maxItems: 100, items: { type: 'string' } } } },
  'post /files/{id}/rename': { required: ['name'], properties: { name: { type: 'string', minLength: 1 } } },
  'post /files/{id}/move': { required: ['folder'], properties: { folder: { type: 'string' } } },
  'post /files/{id}/copy': { properties: { folder: { type: 'string' } } },
  'post /folders': { required: ['name'], properties: { name: { type: 'string', minLength: 1 }, parent: { type: 'string' } } },
  'post /public/note/{token}/open': { properties: { password: { type: 'string', maxLength: 1024 } } },
  'post /shares': { properties: {
    files: { type: 'array', maxItems: 100, items: { type: 'integer', minimum: 1 } },
    folders: { type: 'array', maxItems: 100, items: { type: 'integer', minimum: 1 } },
    fileId: { type: 'integer', minimum: 1 }, folderId: { type: 'integer', minimum: 1 },
    password: { type: 'string', maxLength: 1024 }, expiresIn: { type: 'integer', minimum: 60, maximum: 31536000 },
    maxDownloads: { type: 'integer', minimum: 1, maximum: 1000000 }, oneTime: { type: 'boolean' }
  } },
  'post /rooms': { required: ['hours'], properties: { hours: { type: 'integer', enum: [1, 6, 24, 168] } } },
  'post /upload-requests': { properties: { expiresInHours: { type: 'number', minimum: 1, maximum: 720 }, password: { type: 'string', minLength: 8, maxLength: 200 } } },
  'post /admin/smb/provision': { required: ['passwords'], properties: { passwords: { type: 'object', additionalProperties: { type: 'string', minLength: 8, maxLength: 200 } } } },
  'post /admin/smb/enable': { properties: { sudoMethod: { type: 'string', enum: ['direct', 'pkexec', 'sudo'] }, installDeps: { type: 'boolean' } } },
  'post /admin/smb/disable': { required: ['confirm'], properties: { confirm: { type: 'boolean' } } },
  'put /admin/smb/onboarding': { required: ['completed'], properties: { completed: { type: 'boolean' } } },
  'patch /admin/settings/features': { properties: {
    webdavEnabled: { type: 'boolean' }, localDropEnabled: { type: 'boolean' }, dropRoomsEnabled: { type: 'boolean' },
    registrationEnabled: { type: 'boolean' }, trashRetentionDays: { type: 'integer', minimum: 0, maximum: 3650 },
    uploadMaxGb: { type: 'number', minimum: 1, maximum: 1024 }
  } }
};

const typedJsonResponses = {
  'get /session': 'SessionDiscovery',
  'get /users/me': 'ProfileEnvelope',
  'get /devices': 'DeviceListEnvelope',
  'post /devices': 'DeviceCreateEnvelope',
  'delete /devices/{id}': 'DeviceRevokeEnvelope',
  'get /sessions': 'SessionList',
  'get /files': 'FileListEnvelope',
  'post /files': 'UploadFilesEnvelope',
  'get /files/{id}': 'FileEnvelope',
  'post /files/{id}/rename': 'FileRenameEnvelope',
  'post /files/{id}/move': 'FileMoveEnvelope',
  'post /files/{id}/copy': 'FileCopyEnvelope',
  'get /trash': 'TrashListEnvelope',
  'get /trash/folders': 'FolderTrashListEnvelope',
  'post /folders/{id}/trash': 'FolderTrashMutationEnvelope',
  'post /trash/folders/{id}/restore': 'FolderTrashMutationEnvelope',
  'get /shares': 'ShareListEnvelope',
  'post /shares': 'ShareCreateEnvelope',
  'delete /shares/{token}': 'ShareRevokeEnvelope',
  'post /rooms': 'RoomCreateEnvelope',
  'get /rooms': 'RoomListEnvelope',
  'get /rooms/{code}': 'PublicRoomEnvelope',
  'post /uploads': 'UploadSessionCreateEnvelope',
  'get /uploads/{id}': 'UploadSessionStatusEnvelope',
  'put /uploads/{id}/parts/{n}': 'UploadPartEnvelope',
  'post /uploads/{id}/complete': 'UploadCompleteEnvelope',
  'delete /uploads/{id}': 'UploadCancelEnvelope',
  'get /admin/overview': 'AdminOverviewEnvelope',
  'get /admin/jobs': 'AdminJobListEnvelope',
  'get /admin/jobs/{id}': 'AdminJobEnvelope',
  'post /admin/jobs/{id}/cancel': 'AdminJobCancelEnvelope',
  'get /admin/runtime': 'AdminRuntimeEnvelope',
  'get /admin/runtime/logs': 'AdminRuntimeLogsEnvelope',
  'post /admin/restore': 'RestoreAcceptedEnvelope',
  'get /admin/audit': 'AdminAuditListEnvelope',
  'get /admin/users': 'AdminUserListEnvelope',
  'post /admin/users': 'AdminUserEnvelope',
  'get /admin/users/{id}': 'AdminUserEnvelope',
  'patch /admin/users/{id}': 'AdminUserEnvelope',
  'delete /admin/users/{id}': 'AdminUserDeleteEnvelope',
  'get /admin/users/{userId}/devices': 'DeviceListEnvelope',
  'delete /admin/users/{userId}/devices/{id}': 'DeviceRevokeEnvelope',
  'get /storage/capabilities': 'StorageCapabilitiesEnvelope',
  'get /admin/storage/migration/status': 'MigrationStatusEnvelope',
  'get /admin/storage/capabilities': 'AdminStorageCapabilitiesEnvelope',
  'put /admin/storage/project-ids/{userId}': 'ProjectIdAssignEnvelope',
  'post /admin/smb/provision': 'SmbProvisionEnvelope',
  'get /admin/smb/enable-plan': 'SmbEnablePlanEnvelope',
  'post /admin/smb/enable': 'SmbEnableResultEnvelope',
  'post /admin/smb/disable': 'SmbEnableResultEnvelope',
  'get /admin/smb/enable-status': 'SmbEnablePlanEnvelope',
  'put /admin/smb/onboarding': 'JsonObject',
  'get /admin/fanotify/health': 'FanotifyHealthEnvelope',
  'get /upload-requests': 'UploadRequestListEnvelope',
  'post /upload-requests': 'UploadRequestCreateEnvelope',
  'delete /upload-requests/{id}': 'UploadRequestRevokeEnvelope',
  'get /public/upload-requests/{token}': 'PublicUploadRequestEnvelope',
  'post /public/upload-requests/{token}/files': 'GuestUploadResultEnvelope',
  'post /files/{id}/trash': 'FileTrashEnvelope',
  'post /trash/{id}/restore': 'FileRestoreEnvelope',
  'delete /trash/{id}': 'FileDeleteEnvelope',
  'delete /trash': 'EmptyTrashEnvelope',
  'get /meta': 'MetaDTO',
  'post /auth/login': 'LoginEnvelope',
  'post /auth/register': 'RegistrationEnvelope',
  'post /auth/logout': 'LogoutEnvelope',
  'get /admin/settings/features': 'FeatureSettingsEnvelope',
  'patch /admin/settings/features': 'FeatureSettingsEnvelope',
  'get /search': 'SearchEnvelope',
  'get /admin/users/{userId}/sessions': 'AdminSessionListEnvelope',
  'delete /admin/users/{userId}/sessions/{id}': 'AdminSessionRevokeEnvelope',
  'get /public/note/{token}': 'PublicNoteMetadataEnvelope',
  'post /public/note/{token}/open': 'PublicNoteOpenEnvelope'
};

for (const line of routeRows) {
  const columns = splitTableColumns(line);
  const routeCell = columns[1] || '';
  const auth = (columns[2] || '').trim();
  const contract = (columns[3] || '').trim();
  const codeSpans = [...routeCell.matchAll(/`([^`]+)`/g)].map(match => match[1]);
  for (const span of codeSpans) {
    const match = methodPattern.exec(span.trim());
    if (!match) continue; // Conceptual rows, such as the device-scope note.
    const methods = match[1].split(/[\/|]/).filter(method => methodSet.has(method));
    if (!methods.length) continue;
    parsedGroups += 1;
    for (const route of expandPath(normalizePath(match[2]))) {
      if (!route.startsWith('/api/v1/')) continue;
      const queryNames = [...match[2].matchAll(/[?&]([A-Za-z][A-Za-z0-9_]*)=/g)].map(item => item[1]);
      const params = [...route.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map(item => item[1]);
      for (const method of methods) {
        const key = `${route} ${method.toLowerCase()}`;
        const item = operations.get(route) || {};
        if (item[method.toLowerCase()]) {
          const previous = item[method.toLowerCase()].description;
          const next = contract.replace(/^\|\s*/, '').replace(/\s*\|$/, '');
          if (!previous.includes(next)) item[method.toLowerCase()].description = `${previous}\n\nAlso: ${next}`;
          operations.set(route, item);
          continue;
        }
        const operation = {
          operationId: `${method.toLowerCase()}_${route.replace(/^\/api\/v1\//, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
          summary: `${method} ${route}`,
          description: contract.replace(/^\|\s*/, '').replace(/\s*\|$/, ''),
          'x-request-response-contract': contract.replace(/^\|\s*/, '').replace(/\s*\|$/, ''),
          tags: [route.split('/')[3] || 'core'],
          'x-authentication': auth,
          'x-source': 'docs/API-V1-PLAN.md',
          parameters: [
            ...params.map(name => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
            ...queryNames.map(name => ({ name, in: 'query', required: false, schema: { type: 'string' } }))
          ],
          responses: {
            '400': { description: 'Invalid request.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } },
            '401': { description: 'Authentication required or invalid.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } },
            '403': { description: 'The principal lacks permission.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } },
            '404': { description: 'Resource not found or not owned by the caller.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } },
            '500': { description: 'Unexpected server error.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } } } },
            '503': responseForStatus('503', 'A required service, storage provider, audit write or feature is temporarily unavailable.')
          }
        };
        for (const status of successfulStatuses(route, method.toLowerCase())) {
          if (status === '206') {
            operation.responses[status] = { description: 'Partial content returned for a byte-range request.', content: {
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } }
            } };
          } else if (status === '202') {
            operation.responses[status] = { description: 'Request accepted for asynchronous processing.', content: {
              'application/json': { schema: { $ref: '#/components/schemas/JsonObject' } }
            } };
          } else {
            operation.responses[status] = { description: status === '201' ? 'Resource created; see the operation contract.' : 'Successful response; see the operation contract.', content: {
              'application/json': { schema: { $ref: '#/components/schemas/JsonObject' } }
            } };
          }
        }
        if (method.toLowerCase() === 'head') {
          for (const status of ['200', '206']) if (operation.responses[status]) {
            operation.responses[status] = { description: status === '206' ? 'Partial content metadata for a byte-range request; response body omitted.' : 'Successful response; body omitted.' };
          }
        }
        for (const [status, description] of documentedErrorStatuses(route, method.toLowerCase(), contract)) {
          operation.responses[status] = responseForStatus(status, description);
        }
        operation.security = securityFor(route, method.toLowerCase(), auth);
        if (route === '/api/v1/public/upload-requests/{token}/files' && method.toLowerCase() === 'post') {
          operation.parameters.push({ name: 'X-Upload-Password', in: 'header', required: false,
            description: 'Required only when the upload request is password-protected.', schema: { type: 'string', maxLength: 200 } });
        }
        if (route === '/api/v1/folders' && method.toLowerCase() === 'get') {
          operation.responses['200'].content['application/json'].schema = { $ref: '#/components/schemas/FolderChildrenEnvelope' };
        }
        const responseSchema = typedJsonResponses[`${method.toLowerCase()} ${route.replace(/^\/api\/v1/, '')}`];
        if (responseSchema) {
          for (const status of ['200', '201', '202']) {
            if (operation.responses[status]) {
              operation.responses[status].content['application/json'].schema = { $ref: `#/components/schemas/${responseSchema}` };
            }
          }
        }
        const responseMediaType = binaryResponseTypes.get(`${method.toLowerCase()} ${route.replace(/^\/api\/v1/, '')}`);
        if (responseMediaType) {
          for (const status of ['200', '201', '206']) if (operation.responses[status]?.content) {
            delete operation.responses[status].content['application/json'];
            operation.responses[status].content[responseMediaType] = { schema: { type: 'string', format: 'binary' } };
          }
        }
        if (method.toLowerCase() === 'get' && route === '/api/v1/public/note/{token}/export/{format}' && operation.responses['200']?.content) {
          operation.responses['200'].content = Object.fromEntries([
            'text/markdown', 'text/plain', 'text/html',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          ].map(mediaType => [mediaType, { schema: { type: 'string', format: 'binary' } }]));
        }
        if (route === '/api/v1/admin/backup' && method.toLowerCase() === 'get') {
          operation.responses['200'].content = {
            'application/zip': { schema: { type: 'string', format: 'binary' } }
          };
          operation.responses['200'].headers = {
            'Content-Disposition': { description: 'Attachment filename for the generated backup archive.', schema: { type: 'string' } },
            'Cache-Control': { description: 'Private backup responses are not cached.', schema: { type: 'string', const: 'no-store' } },
            'X-DumpBox-API-Version': { description: 'Version of the API contract used for this response.', schema: { type: 'string', const: '1' } }
          };
        }
        if (/server-sent events|text\/event-stream/i.test(contract) || route.endsWith('/events')) {
          delete operation.responses['200'].content['application/json'];
          operation.responses['200'].content['text/event-stream'] = { schema: { type: 'string' } };
        }
        if (['post', 'put', 'patch'].includes(method.toLowerCase())) {
          const lowerContract = contract.toLowerCase();
          if (/raw request body|raw (?:file )?body/.test(lowerContract)) {
            operation.requestBody = { required: true, description: contract, content: {
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } }
            } };
          } else if (/multipart/.test(lowerContract)) {
            const multipartSchema = route === '/api/v1/files'
              ? { type: 'object', properties: { files: { type: 'array', items: { type: 'string', format: 'binary' } }, folder: { type: 'string' } }, required: ['files'] }
              : route === '/api/v1/public/upload-requests/{token}/files'
                ? { type: 'object', properties: { files: { type: 'array', maxItems: 50, items: { type: 'string', format: 'binary' } } }, required: ['files'] }
              : route === '/api/v1/admin/restore'
                ? { type: 'object', properties: { backup: { type: 'string', format: 'binary' } }, required: ['backup'] }
                : { type: 'object', additionalProperties: true };
            operation.requestBody = { required: true, description: contract, content: {
              'multipart/form-data': { schema: multipartSchema }
            } };
          } else {
            const typed = typedJsonBodies[`${method.toLowerCase()} ${route.replace(/^\/api\/v1/, '')}`];
            operation.requestBody = { required: Boolean(typed), description: contract, content: {
              'application/json': { schema: typed ? { type: 'object', ...typed } : { $ref: '#/components/schemas/JsonObject' } }
            } };
          }
        }
        item[method.toLowerCase()] = operation;
        operations.set(route, item);
      }
    }
  }
}

if (parsedGroups < 45 || operations.size < 35) {
  throw new Error(`Route inventory parsing is incomplete: ${parsedGroups} route groups, ${operations.size} paths`);
}

const document = {
  openapi: '3.1.0',
  info: {
    title: 'dumpbox Client API',
    version: '1.0.0',
    description: 'Generated from the documented native v1 route inventory. dumpbox Core is still under implementation; operation descriptions identify routes that adapt existing compatibility handlers.'
  },
  servers: [{ url: '/api/v1' }],
  paths: Object.fromEntries([...operations.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([route, item]) => [route.replace(/^\/api\/v1/, ''), item])),
  components: {
    securitySchemes: {
      BrowserSession: { type: 'apiKey', in: 'cookie', name: 'connect.sid', description: 'HTTP-only, SameSite=Lax browser session cookie. Secure is enabled when DUMPBOX_COOKIE_SECURE=1; unsafe browser requests must satisfy the same-origin policy.' },
      DeviceBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'dumpbox device token', description: 'A scoped device token. Each operation also enforces the route-specific scope.' },
      LocalDropPeer: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'Short-lived LocalDrop peer credential sent as `Authorization: LocalDrop <token>`. This is separate from account device bearer authentication.' }
    },
    schemas: {
      MetaDTO: {
        type: 'object', required: ['product', 'apiVersion', 'serverVersion', 'minClientVersion', 'capabilities', 'limits', 'deviceScopes'],
        properties: {
          product: { type: 'string' }, apiVersion: { type: 'string' }, serverVersion: { type: 'string' }, minClientVersion: { type: 'string' },
          capabilities: { type: 'object', additionalProperties: { type: 'boolean' } },
          limits: { type: 'object', required: ['maxUploadBytes', 'maxJsonBytes', 'pageSizeDefault', 'pageSizeMax'], properties: {
            maxUploadBytes: { type: 'integer', minimum: 1 }, maxJsonBytes: { type: 'integer', minimum: 1 },
            pageSizeDefault: { type: 'integer', minimum: 1 }, pageSizeMax: { type: 'integer', minimum: 1 }
          } },
          deviceScopes: { type: 'array', items: { type: 'string' } }
        }
      },
      LoginEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['user'], properties: {
        user: { $ref: '#/components/schemas/SessionUserDTO' }
      } } } },
      RegistrationEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'username', 'role', 'enabled', 'quotaBytes', 'createdAt'], properties: {
        id: { type: 'integer', minimum: 1 }, username: { type: 'string' }, role: { enum: ['USER', 'ADMIN'] }, enabled: { type: 'boolean' },
        quotaBytes: { type: 'integer', minimum: 0 }, createdAt: { type: 'string', format: 'date-time' }
      } } } },
      LogoutEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['loggedOut'], properties: { loggedOut: { const: true } } } } },
      FeatureSettingsEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['features'], properties: {
        features: { type: 'object', required: ['webdavEnabled', 'localDropEnabled', 'dropRoomsEnabled', 'registrationEnabled', 'trashRetentionDays', 'uploadMaxGb'], properties: {
          webdavEnabled: { type: 'boolean' }, localDropEnabled: { type: 'boolean' }, dropRoomsEnabled: { type: 'boolean' },
          registrationEnabled: { type: 'boolean' }, trashRetentionDays: { type: 'integer', minimum: 0, maximum: 3650 }, uploadMaxGb: { type: 'number', minimum: 1, maximum: 1024 }
        } }
      } } } },
      SearchResultDTO: { type: 'object', required: ['id', 'kind', 'name', 'folderPath', 'createdAt'], properties: {
        id: { type: 'integer', minimum: 1 }, kind: { enum: ['file', 'folder'] }, name: { type: 'string' }, folderPath: { type: 'string' },
        size: { type: 'integer', minimum: 0 }, mimeType: { type: ['string', 'null'] }, createdAt: { type: 'string', format: 'date-time' }
      } },
      SearchEnvelope: { type: 'object', required: ['data', 'page'], properties: {
        data: { type: 'array', items: { $ref: '#/components/schemas/SearchResultDTO' } }, page: { $ref: '#/components/schemas/Page' }
      } },
      AdminSessionDTO: { type: 'object', required: ['id', 'current', 'expiresAt'], properties: {
        id: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' }, current: { type: 'boolean' }, expiresAt: { type: ['string', 'null'], format: 'date-time' }
      } },
      AdminSessionListEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/AdminSessionDTO' } } } },
      AdminSessionRevokeEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['revoked'], properties: { revoked: { const: true } } } } },
      PublicNoteMetadataEnvelope: { type: 'object', required: ['data'], properties: { data: {
        type: 'object', required: ['passwordRequired', 'title', 'expiresAt'], properties: {
          passwordRequired: { type: 'boolean' }, title: { type: 'string' }, expiresAt: { type: ['string', 'null'], format: 'date-time' }
        }, additionalProperties: false
      } }, additionalProperties: false },
      PublicNoteOpenEnvelope: { type: 'object', required: ['data'], properties: { data: {
        type: 'object', required: ['note', 'allowDownload', 'exports'], properties: {
          note: { type: 'object', required: ['title', 'html', 'updatedAt'], properties: {
            title: { type: 'string' }, html: { type: 'string' }, updatedAt: { type: ['string', 'null'], format: 'date-time' }
          }, additionalProperties: false },
          allowDownload: { type: 'boolean' },
          exports: { anyOf: [
            { type: 'object', additionalProperties: { type: 'string', format: 'uri-reference' } },
            { type: 'null' }
          ] }
        }, additionalProperties: false
      } }, additionalProperties: false },
      ErrorEnvelope: {
        type: 'object', required: ['error'], properties: {
          error: { type: 'object', required: ['code', 'message'], properties: {
            code: { type: 'string' }, message: { type: 'string' }, requestId: { type: 'string' }, details: { type: 'object', additionalProperties: true }
          }, additionalProperties: false }
        }, additionalProperties: false
      },
      Page: { type: 'object', properties: { nextCursor: { type: ['string', 'null'] }, hasMore: { type: 'boolean' } }, additionalProperties: false },
      DataEnvelope: { type: 'object', required: ['data'], properties: { data: {}, page: { $ref: '#/components/schemas/Page' } }, additionalProperties: true },
      FolderDTO: {
        type: 'object', required: ['id', 'name', 'path', 'createdAt'], properties: {
          id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, path: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' }
        }
      },
      FileChildDTO: {
        type: 'object', required: ['id', 'name', 'size', 'createdAt', 'folderPath'], properties: {
          id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, size: { type: 'integer', minimum: 0 },
          mimeType: { type: ['string', 'null'] }, createdAt: { type: 'string', format: 'date-time' },
          folderPath: { type: 'string' }
        }
      },
      FolderChildItem: { allOf: [
        { $ref: '#/components/schemas/FolderDTO' },
        { type: 'object', required: ['kind'], properties: { kind: { const: 'folder' } } }
      ] },
      FileChildItem: { allOf: [
        { $ref: '#/components/schemas/FileChildDTO' },
        { type: 'object', required: ['kind'], properties: { kind: { const: 'file' } } }
      ] },
      FolderChildrenEnvelope: {
        type: 'object', required: ['data', 'page'], properties: {
          data: { type: 'object', required: ['path', 'items', 'folders', 'files'], properties: {
            path: { type: 'string' },
            items: { type: 'array', items: { oneOf: [
              { $ref: '#/components/schemas/FolderChildItem' },
              { $ref: '#/components/schemas/FileChildItem' }
            ] } },
            folders: { type: 'array', items: { $ref: '#/components/schemas/FolderDTO' } },
            files: { type: 'array', items: { $ref: '#/components/schemas/FileChildDTO' } }
          } },
          page: { $ref: '#/components/schemas/Page' }
        }
      },
      SessionDiscovery: {
        type: 'object', required: ['authenticated', 'user'], properties: {
          authenticated: { type: 'boolean' },
          user: { anyOf: [{ $ref: '#/components/schemas/SessionUserDTO' }, { type: 'null' }] }
        }, additionalProperties: false
      },
      SessionUserDTO: {
        type: 'object', required: ['id', 'username', 'role'], properties: {
          id: { type: 'integer', minimum: 1 }, username: { type: 'string' }, role: { enum: ['USER', 'ADMIN'] }
        }, additionalProperties: false
      },
      ProfileDTO: {
        type: 'object', required: ['id', 'username', 'avatar', 'role', 'enabled', 'quotaBytes', 'createdAt', 'lastLoginAt'], properties: {
          id: { type: 'integer', minimum: 1 }, username: { type: 'string' }, avatar: { type: ['string', 'null'] },
          role: { enum: ['USER', 'ADMIN'] }, enabled: { type: 'boolean' }, quotaBytes: { type: 'integer', minimum: 0 },
          createdAt: { type: 'string', format: 'date-time' }, lastLoginAt: { type: ['string', 'null'], format: 'date-time' }
        }, additionalProperties: false
      },
      ProfileEnvelope: { type: 'object', required: ['data'], properties: { data: { $ref: '#/components/schemas/ProfileDTO' } }, additionalProperties: false },
      DeviceDTO: {
        type: 'object', required: ['id', 'name', 'scopes', 'createdAt', 'lastUsedAt', 'revokedAt'], properties: {
          id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, scopes: { type: 'array', items: { type: 'string' } },
          createdAt: { type: 'string', format: 'date-time' }, lastUsedAt: { type: ['string', 'null'], format: 'date-time' },
          revokedAt: { type: ['string', 'null'], format: 'date-time' }
        }, additionalProperties: false
      },
      DeviceListEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/DeviceDTO' } } }, additionalProperties: false },
      DeviceCreateEnvelope: {
        type: 'object', required: ['data', 'token'], properties: {
          data: { type: 'object', required: ['id', 'name', 'scopes', 'createdAt'], properties: {
            id: { type: 'integer', minimum: 1 }, name: { type: 'string' },
            scopes: { type: 'array', items: { type: 'string' } }, createdAt: { type: 'string', format: 'date-time' }
          }, additionalProperties: false },
          token: { type: 'string', description: 'Returned once at creation; store securely.' }
        }, additionalProperties: false
      },
      DeviceRevokeEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'revokedAt'], properties: { id: { type: 'integer' }, revokedAt: { type: 'string', format: 'date-time' } }, additionalProperties: false } }, additionalProperties: false },
      SessionList: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: {
        type: 'object', required: ['id', 'current', 'expiresAt'], properties: {
          id: { type: 'string', description: 'Opaque session handle; raw session IDs are not returned.' },
          current: { type: 'boolean' }, expiresAt: { type: ['string', 'null'], format: 'date-time' }
        }, additionalProperties: false
      } } }, additionalProperties: false },
      FileDTO: {
        type: 'object', required: ['id', 'name', 'size', 'mimeType', 'createdAt', 'folderPath'], properties: {
          id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, size: { type: 'integer', minimum: 0 },
          mimeType: { type: ['string', 'null'] }, createdAt: { type: 'string', format: 'date-time' }, folderPath: { type: 'string' },
          trashedAt: { type: ['string', 'null'], format: 'date-time' }
        }, additionalProperties: false
      },
      FileListEnvelope: { type: 'object', required: ['data', 'page'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/FileDTO' } }, page: { $ref: '#/components/schemas/Page' } }, additionalProperties: false },
      FileEnvelope: { type: 'object', required: ['data'], properties: { data: { $ref: '#/components/schemas/FileDTO' } }, additionalProperties: false },
      UploadFilesEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['folderPath', 'files'], properties: { folderPath: { type: 'string' }, files: { type: 'array', items: { $ref: '#/components/schemas/FileDTO' } } }, additionalProperties: false } }, additionalProperties: false },
      TrashFileDTO: {
        type: 'object', required: ['id', 'name', 'size', 'mimeType', 'createdAt', 'trashedAt', 'folderPath'], properties: {
          id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, size: { type: 'integer', minimum: 0 },
          mimeType: { type: ['string', 'null'] }, createdAt: { type: 'string', format: 'date-time' },
          trashedAt: { type: 'string', format: 'date-time' }, folderPath: { type: 'string' }
        }, additionalProperties: false
      },
      TrashListEnvelope: { type: 'object', required: ['data', 'page'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/TrashFileDTO' } }, page: { $ref: '#/components/schemas/Page' } }, additionalProperties: false },
      FolderTrashDTO: { type: 'object', required: ['id', 'name', 'originalPath', 'folderCount', 'fileCount', 'bytes', 'trashedAt'], properties: {
        id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, originalPath: { type: 'string' },
        folderCount: { type: 'integer', minimum: 1 }, fileCount: { type: 'integer', minimum: 0 },
        bytes: { type: 'integer', minimum: 0 }, trashedAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false },
      FolderTrashListEnvelope: { type: 'object', required: ['data', 'page'], properties: {
        data: { type: 'array', items: { $ref: '#/components/schemas/FolderTrashDTO' } }, page: { $ref: '#/components/schemas/Page' }
      }, additionalProperties: false },
      FolderTrashMutationEnvelope: { type: 'object', required: ['data'], properties: { data: {
        type: 'object', required: ['id', 'originalPath', 'folderCount'], properties: {
          id: { type: 'integer', minimum: 1 }, originalPath: { type: 'string' }, name: { type: 'string' },
          folderCount: { type: 'integer', minimum: 1 }, fileCount: { type: 'integer', minimum: 0 },
          bytes: { type: 'integer', minimum: 0 }, trashedAt: { type: 'string', format: 'date-time' },
          restoredFileCount: { type: 'integer', minimum: 0 }, cleanupPending: { type: 'boolean' }
        }, additionalProperties: false
      } }, additionalProperties: false },
      FileRenameEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'integer' }, name: { type: 'string' } }, additionalProperties: false } }, additionalProperties: false },
      FileMoveEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'folderPath'], properties: { id: { type: 'integer' }, folderPath: { type: 'string' } }, additionalProperties: true } }, additionalProperties: false },
      FileCopyEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'name', 'size', 'mimeType', 'folderPath'], properties: { id: { type: 'integer' }, name: { type: 'string' }, size: { type: 'integer' }, mimeType: { type: ['string', 'null'] }, folderPath: { type: 'string' } }, additionalProperties: false } }, additionalProperties: false },
      FileTrashEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'trashed'], properties: { id: { type: 'integer' }, trashed: { const: true } }, additionalProperties: false } }, additionalProperties: false },
      FileRestoreEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'restored'], properties: { id: { type: 'integer' }, restored: { const: true } }, additionalProperties: false } }, additionalProperties: false },
      FileDeleteEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'deleted', 'cleanupPending'], properties: { id: { type: 'integer' }, deleted: { const: true }, cleanupPending: { type: 'boolean' } }, additionalProperties: false } }, additionalProperties: false },
      EmptyTrashEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['deletedCount', 'cleanupPending'], properties: { deletedCount: { type: 'integer', minimum: 0 }, cleanupPending: { type: 'boolean' } }, additionalProperties: false } }, additionalProperties: false },
      ShareItemDTO: { type: 'object', required: ['type', 'id', 'name'], properties: {
        type: { enum: ['file', 'folder'] }, id: { type: 'integer', minimum: 1 }, name: { type: 'string' }
      }, additionalProperties: false },
      ShareDTO: { type: 'object', required: ['token', 'type', 'createdAt', 'expiresAt', 'maxDownloads', 'downloadCount', 'oneTime', 'revoked', 'passwordRequired', 'items'], properties: {
        token: { type: 'string' }, type: { enum: ['file', 'folder', 'bundle'] }, createdAt: { type: 'string', format: 'date-time' },
        expiresAt: { type: ['string', 'null'], format: 'date-time' }, maxDownloads: { type: ['integer', 'null'], minimum: 1 },
        downloadCount: { type: 'integer', minimum: 0 }, oneTime: { type: 'boolean' }, revoked: { type: 'boolean' },
        passwordRequired: { type: 'boolean' }, items: { type: 'array', items: { $ref: '#/components/schemas/ShareItemDTO' } }
      }, additionalProperties: false },
      ShareListEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/ShareDTO' } } }, additionalProperties: false },
      ShareCreateEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['token', 'type', 'url', 'createdAt', 'expiresAt', 'maxDownloads', 'oneTime', 'passwordRequired', 'items'], properties: {
        token: { type: 'string' }, type: { enum: ['file', 'folder', 'bundle'] }, url: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' },
        expiresAt: { type: ['string', 'null'], format: 'date-time' }, maxDownloads: { type: ['integer', 'null'], minimum: 1 },
        oneTime: { type: 'boolean' }, passwordRequired: { type: 'boolean' }, items: { type: 'array', items: { $ref: '#/components/schemas/ShareItemDTO' } }
      }, additionalProperties: false } }, additionalProperties: false },
      ShareRevokeEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['token', 'revoked', 'revokedAt'], properties: {
        token: { type: 'string' }, revoked: { const: true }, revokedAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false } }, additionalProperties: false },
      RoomDTO: { type: 'object', required: ['id', 'code', 'createdAt', 'expiresAt', 'fileCount', 'storedBytes'], properties: {
        id: { type: 'integer', minimum: 1 }, code: { type: 'string', pattern: '^[A-HJ-NP-Z2-9]{6}$' },
        createdAt: { type: 'string', format: 'date-time' }, expiresAt: { type: 'string', format: 'date-time' },
        fileCount: { type: 'integer', minimum: 0 }, storedBytes: { type: 'integer', minimum: 0 }
      }, additionalProperties: false },
      RoomCreateEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['code', 'createdAt', 'expiresAt'], properties: {
        code: { type: 'string', pattern: '^[A-HJ-NP-Z2-9]{6}$' }, createdAt: { type: 'string', format: 'date-time' }, expiresAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false } }, additionalProperties: false },
      RoomListEnvelope: { type: 'object', required: ['data', 'page'], properties: {
        data: { type: 'array', items: { $ref: '#/components/schemas/RoomDTO' } }, page: { $ref: '#/components/schemas/Page' }
      }, additionalProperties: false },
      RoomFileDTO: { type: 'object', required: ['id', 'name', 'size', 'mimeType', 'createdAt'], properties: {
        id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, size: { type: 'integer', minimum: 0 },
        mimeType: { type: ['string', 'null'] }, createdAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false },
      PublicRoomEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['code', 'createdAt', 'expiresAt', 'owner', 'files', 'page'], properties: {
        code: { type: 'string', pattern: '^[A-HJ-NP-Z2-9]{6}$' }, createdAt: { type: 'string', format: 'date-time' },
        expiresAt: { type: 'string', format: 'date-time' }, owner: { type: 'boolean' },
        files: { type: 'array', items: { $ref: '#/components/schemas/RoomFileDTO' } }, page: { $ref: '#/components/schemas/Page' }
      }, additionalProperties: false } }, additionalProperties: false },
      UploadSessionCreateEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'partSize', 'expiresAt'], properties: {
        id: { type: 'string', pattern: '^upl_[A-Za-z0-9_-]{32}$' }, partSize: { const: 8388608 }, expiresAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false } }, additionalProperties: false },
      UploadSessionOpenDTO: { type: 'object', required: ['id', 'status', 'name', 'size', 'mime', 'folder', 'receivedBytes', 'partSize', 'receivedParts', 'partCount', 'expiresAt'], properties: {
        id: { type: 'string', pattern: '^upl_[A-Za-z0-9_-]{32}$' }, status: { const: 'open' }, name: { type: 'string' }, size: { type: 'integer', minimum: 0 },
        mime: { type: ['string', 'null'] }, folder: { type: 'string' }, receivedBytes: { type: 'integer', minimum: 0 }, partSize: { const: 8388608 },
        receivedParts: { type: 'array', items: { type: 'integer', minimum: 0 } }, partCount: { type: 'integer', minimum: 0 }, expiresAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false },
      UploadSessionCompletedDTO: { type: 'object', required: ['id', 'status', 'file'], properties: {
        id: { type: 'string', pattern: '^upl_[A-Za-z0-9_-]{32}$' }, status: { const: 'completed' }, file: { anyOf: [{ $ref: '#/components/schemas/FileDTO' }, { type: 'null' }] }
      }, additionalProperties: false },
      UploadSessionStatusEnvelope: { type: 'object', required: ['data'], properties: { data: { oneOf: [
        { $ref: '#/components/schemas/UploadSessionOpenDTO' }, { $ref: '#/components/schemas/UploadSessionCompletedDTO' }
      ] } }, additionalProperties: false },
      UploadPartEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'partNumber', 'receivedBytes', 'partSize'], properties: {
        id: { type: 'string', pattern: '^upl_[A-Za-z0-9_-]{32}$' }, partNumber: { type: 'integer', minimum: 0 }, receivedBytes: { type: 'integer', minimum: 0 }, partSize: { const: 8388608 }
      }, additionalProperties: false } }, additionalProperties: false },
      UploadCompleteEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['idempotent', 'file'], properties: {
        idempotent: { type: 'boolean' }, file: { $ref: '#/components/schemas/FileDTO' }
      }, additionalProperties: false } }, additionalProperties: false },
      UploadCancelEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['cancelled'], properties: { cancelled: { const: true } }, additionalProperties: false } }, additionalProperties: false },
      AdminOverviewEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['users', 'enabled', 'admins', 'activeFiles', 'trash', 'activeShares'], properties: {
        users: { type: 'integer', minimum: 0 }, enabled: { type: 'integer', minimum: 0 }, admins: { type: 'integer', minimum: 0 },
        activeFiles: { type: 'object', required: ['count', 'bytes'], properties: { count: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } }, additionalProperties: false },
        trash: { type: 'object', required: ['count', 'bytes'], properties: { count: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } }, additionalProperties: false },
        activeShares: { type: 'integer', minimum: 0 }
      }, additionalProperties: false } }, additionalProperties: false },
      AdminJobDTO: { type: 'object', required: ['id', 'type', 'status', 'attempts', 'maxAttempts', 'availableAt', 'leaseUntil', 'lastError', 'result', 'cancellationRequested', 'createdAt', 'updatedAt'], properties: {
        id: { type: 'integer', minimum: 1 }, type: { type: 'string' }, status: { enum: ['pending', 'running', 'succeeded', 'failed', 'cancelled'] },
        attempts: { type: 'integer', minimum: 0 }, maxAttempts: { type: 'integer', minimum: 1 },
        availableAt: { type: ['integer', 'null'] }, leaseUntil: { type: ['integer', 'null'] }, lastError: { type: ['string', 'null'] },
        result: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'array' }, { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] }, cancellationRequested: { type: 'boolean' },
        createdAt: { type: 'integer' }, updatedAt: { type: 'integer' }
      }, additionalProperties: false },
      AdminJobListEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/AdminJobDTO' } } }, additionalProperties: false },
      AdminJobEnvelope: { type: 'object', required: ['data'], properties: { data: { $ref: '#/components/schemas/AdminJobDTO' } }, additionalProperties: false },
      AdminJobCancelEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'status'], properties: {
        id: { type: 'integer', minimum: 1 }, status: { enum: ['cancelled', 'cancellation_requested'] }
      }, additionalProperties: false } }, additionalProperties: false },
      AdminRuntimeEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['adapter', 'supported', 'canControl'], properties: {
        adapter: { type: 'string' }, supported: { type: 'boolean' }, canControl: { type: 'boolean' }, unit: { type: 'string' },
        activeState: { type: 'string' }, subState: { type: 'string' }, loadState: { type: 'string' }, reason: { type: 'string' }
      }, additionalProperties: true } }, additionalProperties: false },
      AdminRuntimeLogsEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['supported', 'adapter', 'unit', 'lines'], properties: {
        supported: { type: 'boolean' }, adapter: { type: 'string' }, unit: { type: 'string' }, lines: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }
      }, additionalProperties: false } }, additionalProperties: false },
      RestoreAcceptedEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['ok', 'restarting', 'message'], properties: {
        ok: { const: true }, restarting: { const: true }, message: { type: 'string' }
      }, additionalProperties: false } }, additionalProperties: false },
      AdminAuditEventDTO: { type: 'object', required: ['id', 'actorId', 'action', 'targetType', 'targetId', 'result', 'requestIp', 'requestId', 'createdAt'], properties: {
        id: { type: 'integer', minimum: 1 }, actorId: { type: ['integer', 'null'] }, action: { type: 'string' },
        targetType: { type: ['string', 'null'] }, targetId: { type: ['string', 'null'] }, result: { enum: ['success', 'failure'] },
        requestIp: { type: ['string', 'null'] }, requestId: { type: ['string', 'null'] }, createdAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false },
      AdminAuditListEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/AdminAuditEventDTO' } } }, additionalProperties: false },
      AdminUserDTO: { type: 'object', required: ['id', 'username', 'role', 'enabled', 'quotaBytes', 'createdAt', 'lastLoginAt', 'avatar'], properties: {
        id: { type: 'integer', minimum: 1 }, username: { type: 'string' }, role: { enum: ['ADMIN', 'USER'] }, enabled: { type: 'boolean' },
        quotaBytes: { type: 'integer', minimum: 0 }, createdAt: { type: 'string', format: 'date-time' },
        lastLoginAt: { type: ['string', 'null'], format: 'date-time' }, avatar: { type: ['string', 'null'] }
      }, additionalProperties: false },
      AdminUserListEnvelope: { type: 'object', required: ['data', 'page'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/AdminUserDTO' } }, page: { $ref: '#/components/schemas/Page' } }, additionalProperties: false },
      AdminUserEnvelope: { type: 'object', required: ['data'], properties: { data: { $ref: '#/components/schemas/AdminUserDTO' } }, additionalProperties: false },
      AdminUserDeleteEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'deleted'], properties: { id: { type: 'integer', minimum: 1 }, deleted: { const: true } }, additionalProperties: false } }, additionalProperties: false },
      StorageCapabilitiesEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['quota', 'limits', 'capabilities'], properties: {
        quota: { type: 'object', required: ['usedBytes', 'trashBytes', 'reservedBytes', 'quotaBytes', 'availableBytes'], properties: {
          usedBytes: { type: 'integer', minimum: 0 }, trashBytes: { type: 'integer', minimum: 0 }, reservedBytes: { type: 'integer', minimum: 0 },
          quotaBytes: { type: 'integer', minimum: 0 }, availableBytes: { type: 'integer', minimum: 0 }
        }, additionalProperties: false },
        limits: { type: 'object', required: ['maxUploadBytes'], properties: { maxUploadBytes: { type: 'integer', minimum: 1 } }, additionalProperties: false },
        capabilities: { type: 'object', required: ['upload', 'download', 'fileSearch', 'folderOperations', 'publicSharing', 'dropRooms', 'localDropSignalling', 'webdav', 'resumableUploads', 'multiRootUserStorage'], properties: {
          upload: { type: 'boolean' }, download: { type: 'boolean' }, fileSearch: { type: 'boolean' }, folderOperations: { type: 'boolean' },
          publicSharing: { type: 'boolean' }, dropRooms: { type: 'boolean' }, localDropSignalling: { type: 'boolean' }, webdav: { type: 'boolean' },
          resumableUploads: { type: 'boolean' }, multiRootUserStorage: { type: 'boolean' }
        }, additionalProperties: false }
      }, additionalProperties: false } }, additionalProperties: false },
      MigrationStatusEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
      AdminStorageCapabilitiesEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
      ProjectIdAssignEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['userId', 'projectId'], properties: {
        userId: { type: 'integer', minimum: 1 }, projectId: { type: 'integer', minimum: 1, maximum: 2147483647 }
      }, additionalProperties: false } }, additionalProperties: false },
      SmbProvisionEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
      SmbEnablePlanEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
      SmbEnableResultEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
      FanotifyHealthEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', additionalProperties: true } }, additionalProperties: false },
      UploadRequestDTO: { type: 'object', required: ['id', 'token', 'url', 'createdAt', 'expiresAt', 'passwordRequired', 'revoked'], properties: {
        id: { type: 'integer', minimum: 1 }, token: { type: 'string', minLength: 40, maxLength: 60 }, url: { type: 'string' },
        createdAt: { type: 'string', format: 'date-time' }, expiresAt: { type: 'string', format: 'date-time' },
        passwordRequired: { type: 'boolean' }, revoked: { type: 'boolean' }
      }, additionalProperties: false },
      UploadRequestListEnvelope: { type: 'object', required: ['data', 'page'], properties: { data: { type: 'array', items: { $ref: '#/components/schemas/UploadRequestDTO' } }, page: { $ref: '#/components/schemas/Page' } }, additionalProperties: false },
      UploadRequestCreateEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['id', 'token', 'createdAt', 'expiresAt', 'passwordRequired', 'url'], properties: {
        id: { type: 'integer', minimum: 1 }, token: { type: 'string', minLength: 40, maxLength: 60 }, createdAt: { type: 'string', format: 'date-time' },
        expiresAt: { type: 'string', format: 'date-time' }, passwordRequired: { type: 'boolean' }, url: { type: 'string' }
      }, additionalProperties: false } }, additionalProperties: false },
      UploadRequestRevokeEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['revoked'], properties: { revoked: { const: true } }, additionalProperties: false } }, additionalProperties: false },
      PublicUploadRequestEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['ok', 'passwordRequired', 'expiresAt'], properties: {
        ok: { const: true }, passwordRequired: { type: 'boolean' }, expiresAt: { type: 'string', format: 'date-time' }
      }, additionalProperties: false } }, additionalProperties: false },
      GuestUploadResultEnvelope: { type: 'object', required: ['data'], properties: { data: { type: 'object', required: ['ok', 'uploaded'], properties: {
        ok: { const: true }, uploaded: { type: 'integer', minimum: 1, maximum: 50 }
      }, additionalProperties: false } }, additionalProperties: false },
      JsonObject: { type: 'object', additionalProperties: true }
    }
  },
  'x-contract-source': 'docs/API-V1-PLAN.md',
  'x-contract-status': 'partial; see docs/CORE-COMPLETION-LEDGER.md'
};

fs.writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`);
console.log(`Generated ${path.relative(root, outputPath)}: ${parsedGroups} documented route groups, ${operations.size} paths.`);
