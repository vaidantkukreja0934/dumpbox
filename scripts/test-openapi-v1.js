'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
execFileSync(process.execPath, [path.join(root, 'scripts/generate-openapi-v1.js')], { cwd: root, stdio: 'pipe' });
const document = JSON.parse(fs.readFileSync(path.join(root, 'docs/openapi-v1.json'), 'utf8'));

function firstRouteArgument(source, start) {
  let quote = null, escaped = false, depth = 0;
  for (let index = start; index < source.length; index++) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') { quote = character; continue; }
    if (character === '[' || character === '{' || character === '(') depth++;
    else if (character === ']' || character === '}' || character === ')') {
      if (depth === 0) return source.slice(start, index);
      depth--;
    } else if (character === ',' && depth === 0) return source.slice(start, index);
  }
  return source.slice(start);
}

function assertLiteralV1RoutesDocumented() {
  const files = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && file.endsWith('.js')) files.push(file);
    }
  }
  visit(path.join(root, 'backend'));
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const registrations = /\bapp\.(get|post|put|patch|delete|head|options)\s*\(/g;
    for (let match; (match = registrations.exec(source));) {
      const open = registrations.lastIndex;
      const argument = firstRouteArgument(source, open);
      const routeStrings = [...argument.matchAll(/['"`]([^'"`]+)['"`]/g)].map(item => item[1]);
      for (const route of routeStrings.filter(value => value.startsWith('/api/v1/') && !value.includes('${'))) {
        const normalized = route.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, '{$1}').replace(/^\/api\/v1/, '');
        const method = match[1].toLowerCase();
        if (!document.paths[normalized]?.[method]) missing.push(`${method.toUpperCase()} ${route} (${path.relative(root, file)})`);
      }
    }
  }
  assert.deepEqual(missing, [], `literal Express v1 routes must appear in the generated API contract: ${missing.join(', ')}`);
}

assert.equal(document.openapi, '3.1.0');
assert.equal(document.servers[0].url, '/api/v1');
assert.equal(document['x-contract-status'], 'partial; see docs/CORE-COMPLETION-LEDGER.md');
assert(Object.keys(document.paths).length >= 90, 'document includes the documented native and compatibility route inventory');
assert(!Object.keys(document.paths).some(route => /[\[\]()|]/.test(route)), 'OpenAPI paths do not contain shorthand notation');
assert(!Object.keys(document.paths).some(route => route.startsWith('/api/v1/')), 'server prefix is applied exactly once');
assert(document.paths['/meta']?.get?.security?.length === 0, 'public metadata requires no auth');
assert.equal(document.paths['/meta']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/MetaDTO');
assert.deepEqual(document.components.schemas.MetaDTO.required, ['product', 'apiVersion', 'serverVersion', 'minClientVersion', 'capabilities', 'limits', 'deviceScopes']);
assert.equal(document.paths['/auth/login']?.post?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/LoginEnvelope');
assert.equal(document.paths['/auth/register']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/RegistrationEnvelope');
assert.equal(document.paths['/auth/logout']?.post?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/LogoutEnvelope');
assert.equal(document.paths['/admin/settings/features']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/FeatureSettingsEnvelope');
assert(document.paths['/admin/settings/features']?.patch?.requestBody?.content['application/json']?.schema?.properties?.trashRetentionDays);
assert.equal(document.paths['/search']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/SearchEnvelope');
assert.deepEqual(document.components.schemas.SearchResultDTO.properties.mimeType.type, ['string', 'null'],
  'search file MIME metadata can reflect legacy rows without a stored MIME type');
assert.equal(document.paths['/admin/users/{userId}/sessions']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminSessionListEnvelope');
assert.equal(document.paths['/admin/users/{userId}/sessions/{id}']?.delete?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminSessionRevokeEnvelope');
assert.deepEqual(document.paths['/users/me']?.get?.security, [{ BrowserSession: [] }, { DeviceBearer: [] }]);
assert.deepEqual(document.paths['/files']?.get?.security, [{ BrowserSession: [] }, { DeviceBearer: [] }], 'user routes allow supported scoped device credentials');
assert.deepEqual(document.paths['/local/config']?.get?.security, [], 'LocalDrop configuration is public');
assert.deepEqual(document.paths['/local/create']?.post?.security, [], 'LocalDrop peer creation is public');
assert.deepEqual(document.paths['/local/signal']?.post?.security, [{ LocalDropPeer: [] }], 'LocalDrop peer routes use their separate credential scheme');
assert.deepEqual(document.paths['/session']?.get?.security, [{}, { BrowserSession: [] }, { DeviceBearer: [] }], 'optional session discovery permits anonymous access');
assert.equal(document.components.securitySchemes.LocalDropPeer.name, 'Authorization');
assert(document.paths['/admin/server/start']?.post && document.paths['/admin/server/stop']?.post);
assert.equal(document.paths['/files/{id}/content']?.get?.parameters?.[0]?.name, 'id');
assert(document.paths['/files/{id}/content']?.get?.responses['200']?.content['application/octet-stream']);
assert.equal(document.paths['/folders']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/FolderChildrenEnvelope');
assert.deepEqual(document.components.schemas.FolderChildrenEnvelope.properties.data.required, ['path', 'items', 'folders', 'files']);
assert.equal(document.components.schemas.FileChildItem.allOf[1].properties.kind.const, 'file');
assert.equal(document.paths['/session']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/SessionDiscovery');
assert.equal(document.paths['/users/me']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/ProfileEnvelope');
assert.equal(document.paths['/devices']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/DeviceListEnvelope');
assert.equal(document.paths['/devices']?.post?.responses['503']?.content['application/json']?.schema?.$ref, '#/components/schemas/ErrorEnvelope',
  'device issuance documents transactional audit/service failure');
assert.equal(document.paths['/devices/{id}']?.delete?.responses['503']?.content['application/json']?.schema?.$ref, '#/components/schemas/ErrorEnvelope',
  'device revocation documents transactional audit/service failure');
assert(document.paths['/auth/login']?.post?.responses['429']?.headers?.['Retry-After']);
assert.equal(document.paths['/files/{id}/content']?.get?.responses['416']?.content, undefined,
  'unsatisfiable content ranges are documented as an empty response');
assert.equal(document.components.schemas.DeviceCreateEnvelope.properties.data.required.join(','), 'id,name,scopes,createdAt');
assert.equal(document.paths['/files']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/FileListEnvelope');
assert.equal(document.paths['/files']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadFilesEnvelope');
assert(!document.paths['/admin/audit']?.get?.responses['201']);
assert(!document.paths['/admin/audit']?.get?.responses['202']);
assert(!document.paths['/admin/audit']?.get?.responses['204']);
assert(!document.paths['/admin/audit']?.get?.responses['206']);
assert(document.paths['/files/{id}/content']?.get?.responses['206']?.content['application/octet-stream']);
assert(!document.paths['/files/{id}/content']?.get?.responses['201']);
assert(!document.paths['/files/{id}/content']?.get?.responses['202']);
assert(!document.paths['/files/{id}/content']?.get?.responses['204']);
assert.deepEqual(Object.keys(document.paths['/events']?.get?.responses['200']?.content || {}), ['text/event-stream']);
assert(!document.paths['/events']?.get?.responses['201']);
assert(!document.paths['/events']?.get?.responses['202']);
assert(document.paths['/files']?.post?.responses['201']);
assert(!document.paths['/files']?.post?.responses['200'], 'file upload reports its resource-creation status');
assert.equal(document.paths['/admin/restore']?.post?.responses['202']?.description, 'Request accepted for asynchronous processing.');
assert(!document.paths['/admin/restore']?.post?.responses['200'], 'restore reports its real accepted response rather than a generic success status');
assert(document.paths['/admin/jobs/{id}/cancel']?.post?.responses['200']);
assert(document.paths['/admin/jobs/{id}/cancel']?.post?.responses['202']);
assert.equal(document.paths['/files/{id}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/FileEnvelope');
assert.equal(document.paths['/trash']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/TrashListEnvelope');
assert.equal(document.paths['/shares']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/ShareListEnvelope');
assert.equal(document.paths['/shares']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/ShareCreateEnvelope');
assert.equal(document.paths['/shares/{token}']?.delete?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/ShareRevokeEnvelope');
assert.equal(document.paths['/rooms']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/RoomCreateEnvelope');
assert.equal(document.paths['/rooms']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/RoomListEnvelope');
assert.equal(document.paths['/rooms/{code}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/PublicRoomEnvelope');
assert.equal(document.paths['/public/note/{token}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/PublicNoteMetadataEnvelope');
assert.equal(document.paths['/public/note/{token}/open']?.post?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/PublicNoteOpenEnvelope');
assert(document.paths['/public/note/{token}/file/{fileId}']?.get?.responses['200']?.content['application/octet-stream']);
assert(document.paths['/public/note/{token}/export/{format}']?.get?.responses['200']?.content['application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
assert.equal(document.paths['/uploads']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadSessionCreateEnvelope');
assert.equal(document.paths['/uploads/{id}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadSessionStatusEnvelope');
assert.equal(document.paths['/uploads/{id}/parts/{n}']?.put?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadPartEnvelope');
assert.equal(document.paths['/uploads/{id}/complete']?.post?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadCompleteEnvelope');
assert.equal(document.paths['/uploads/{id}']?.delete?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadCancelEnvelope');
assert.deepEqual(document.paths['/uploads/{id}/parts/{n}']?.put?.requestBody?.content['application/octet-stream']?.schema, { type: 'string', format: 'binary' });
assert.equal(document.paths['/admin/overview']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminOverviewEnvelope');
assert.equal(document.paths['/admin/jobs']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminJobListEnvelope');
assert(document.components.schemas.AdminJobDTO.properties.status.enum.includes('succeeded'), 'job status DTO matches the durable queue state');
assert.equal(document.paths['/admin/jobs/{id}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminJobEnvelope');
assert.equal(document.paths['/admin/jobs/{id}/cancel']?.post?.responses['202']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminJobCancelEnvelope');
assert.equal(document.paths['/admin/runtime']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminRuntimeEnvelope');
assert.equal(document.paths['/admin/runtime/logs']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminRuntimeLogsEnvelope');
assert.equal(document.paths['/admin/restore']?.post?.responses['202']?.content['application/json']?.schema?.$ref, '#/components/schemas/RestoreAcceptedEnvelope');
assert.deepEqual(document.paths['/admin/backup']?.get?.responses['200']?.content, {
  'application/zip': { schema: { type: 'string', format: 'binary' } }
}, 'backup route documents the actual ZIP stream media type');
assert.equal(document.paths['/admin/backup']?.get?.responses['200']?.headers?.['Content-Disposition']?.schema?.type, 'string');
assert.equal(document.paths['/admin/backup']?.get?.responses['200']?.headers?.['Cache-Control']?.schema?.const, 'no-store');
assert.equal(document.paths['/admin/audit']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminAuditListEnvelope');
assert.equal(document.paths['/admin/users']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminUserListEnvelope');
assert.equal(document.paths['/admin/users']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminUserEnvelope');
assert.equal(document.paths['/admin/users/{id}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminUserEnvelope');
assert.equal(document.paths['/admin/users/{id}']?.patch?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminUserEnvelope');
assert.equal(document.paths['/admin/users/{id}']?.delete?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/AdminUserDeleteEnvelope');
assert.deepEqual(document.components.schemas.AdminUserDeleteEnvelope.properties.data.required, ['id', 'deleted']);
assert.equal(document.paths['/admin/users/{userId}/devices']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/DeviceListEnvelope');
assert.equal(document.paths['/admin/users/{userId}/devices/{id}']?.delete?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/DeviceRevokeEnvelope');
assert.equal(document.paths['/admin/users/{userId}/devices/{id}']?.delete?.responses['503']?.content['application/json']?.schema?.$ref, '#/components/schemas/ErrorEnvelope');
assert.equal(document.paths['/storage/capabilities']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/StorageCapabilitiesEnvelope');
assert.equal(document.paths['/upload-requests']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadRequestListEnvelope');
assert.equal(document.paths['/upload-requests']?.post?.responses['201']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadRequestCreateEnvelope');
assert.equal(document.paths['/upload-requests/{id}']?.delete?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/UploadRequestRevokeEnvelope');
assert.equal(document.paths['/public/upload-requests/{token}']?.get?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/PublicUploadRequestEnvelope');
assert.equal(document.paths['/public/upload-requests/{token}/files']?.post?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/GuestUploadResultEnvelope');
assert.deepEqual(document.paths['/public/upload-requests/{token}/files']?.post?.requestBody?.content['multipart/form-data']?.schema?.required, ['files']);
assert.equal(document.paths['/public/upload-requests/{token}/files']?.post?.requestBody?.content['multipart/form-data']?.schema?.properties?.files?.items?.format, 'binary');
assert(document.paths['/public/upload-requests/{token}/files']?.post?.parameters?.some(parameter => parameter.name === 'X-Upload-Password' && parameter.in === 'header'));
assert.equal(document.paths['/trash/{id}/restore']?.post?.responses['200']?.content['application/json']?.schema?.$ref, '#/components/schemas/FileRestoreEnvelope');
assert(document.paths['/events']?.get?.responses['200']?.content['text/event-stream']);
assert(document.paths['/admin/restore']?.post?.requestBody?.content['multipart/form-data']);
assert.deepEqual(document.paths['/admin/restore']?.post?.requestBody?.content['multipart/form-data']?.schema?.required, ['backup']);
assert.deepEqual(document.paths['/auth/register']?.post?.requestBody?.content['application/json']?.schema?.required, ['username', 'password']);
assert.deepEqual(document.paths['/files/{id}/rename']?.post?.requestBody?.content['application/json']?.schema?.required, ['name']);
assert.equal(document.paths['/shares']?.post?.requestBody?.content['application/json']?.schema?.properties?.oneTime?.type, 'boolean');
assert.equal(document.paths['/files']?.post?.requestBody?.content['multipart/form-data']?.schema?.properties?.files?.items?.format, 'binary');
assert.equal(document.components.schemas.ErrorEnvelope.properties.error.properties.code.type, 'string');
assert(Object.values(document.paths).flatMap(item => Object.values(item))
  .every(operation => typeof operation['x-request-response-contract'] === 'string' && Object.keys(operation.responses).some(status => status.startsWith('2'))));
assertLiteralV1RoutesDocumented();

console.log(`OpenAPI contract checks passed: ${Object.keys(document.paths).length} paths, ${Object.values(document.paths).reduce((sum, item) => sum + Object.keys(item).length, 0)} operations.`);
