#!/usr/bin/env node
// Phase 2C cross-user trash isolation: another user must never be able to
// restore or delete a trashed file owned by someone else.
'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');

const BASE = process.env.DUMPBOX_TEST_BASE || 'http://127.0.0.1:3072';
const PASSWORD = 'dumpbox-test-password-ownership-fixture-7e4a91';

function makeClient() {
  let cookie = '';
  return {
    async request(method, route, json, { body, headers = {} } = {}) {
      const h = { ...headers };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) h.Origin = h.Origin || BASE;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && json !== undefined) h['Content-Type'] = 'application/json';
      if (cookie) h.cookie = cookie;
      const res = await fetch(BASE + route, {
        method,
        headers: h,
        body: json !== undefined ? JSON.stringify(json) : body
      });
      const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (set.length) cookie = set.map(c => c.split(';')[0]).join('; ');
      const text = await res.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: res.status, body: parsed, text };
    }
  };
}

async function makeUser(admin, username) {
  const create = await admin.request('POST', '/api/admin/users', { username, password: PASSWORD, quotaBytes: 1024 ** 3 });
  assert.equal(create.status, 200, `create ${username}: ${create.text}`);
  const client = makeClient();
  const login = await client.request('POST', '/api/login', { username, password: PASSWORD });
  assert.equal(login.status, 200, `login ${username}: ${login.text}`);
  return client;
}

async function upload(client, name, content) {
  const boundary = 'DumpBoxTrashBoundary' + Date.now() + Math.random().toString(16).slice(2);
  const body = `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="files"; filename="${name}"\r\n` +
    'Content-Type: text/plain\r\n\r\n' +
    `${content}\r\n` +
    `--${boundary}--\r\n`;
  const res = await client.request('POST', '/api/upload', undefined, {
    body: Buffer.from(body),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, Origin: BASE }
  });
  const parsed = res.body;
  if (res.status !== 200 || !parsed || !Array.isArray(parsed.ids) || !parsed.ids.length) {
    throw new Error(`Upload failed (${res.status}): ${res.text}`);
  }
  return { id: Number(parsed.ids[0]) };
}

(async () => {
  const admin = makeClient();
  // Inside test-isolated.sh a 'tester' admin already exists (setup is a
  // no-op there, so a second admin account cannot be created).
  const adminLogin = await admin.request('POST', '/api/login', { username: 'tester', password: 'pw-tester-123' });
  if (adminLogin.status !== 200) {
    const setup = await admin.request('POST', '/api/setup', { username: 'trashadmin', password: 'trash-admin-pass-123' });
    assert.ok([200, 409].includes(setup.status), `setup: ${setup.text}`);
    const ownLogin = await admin.request('POST', '/api/login', { username: 'trashadmin', password: 'trash-admin-pass-123' });
    assert.equal(ownLogin.status, 200, `admin login: ${ownLogin.text}`);
  }

  const A = await makeUser(admin, 'trasha');
  const B = await makeUser(admin, 'trashb');

  const fa = await upload(A, 'a-secret.txt', 'A private content');
  const fb = await upload(B, 'b-file.txt', 'B content');
  assert.ok(fa.id && fb.id);

  const trashA = await A.request('POST', `/api/files/${fa.id}/trash`, {});
  assert.equal(trashA.status, 200);
  const trashB = await B.request('POST', `/api/files/${fb.id}/trash`, {});
  assert.equal(trashB.status, 200);

  // B cannot restore or permanently delete A's trashed file.
  const bRestore = await B.request('POST', `/api/files/${fa.id}/restore`, {});
  assert.equal(bRestore.status, 404, `B restore of A file expected 404, got ${bRestore.status}`);
  const bDelete = await B.request('DELETE', `/api/files/${fa.id}`);
  assert.equal(bDelete.status, 404, `B delete of A file expected 404, got ${bDelete.status}`);

  // A can still restore their own file.
  const aRestore = await A.request('POST', `/api/files/${fa.id}/restore`, {});
  assert.equal(aRestore.status, 200);
  const aDownload = await A.request('GET', `/api/files/${fa.id}/download`);
  assert.equal(aDownload.status, 200);
  assert.equal(aDownload.text, 'A private content');

  console.log('Trash ownership tests passed: cross-user restore/delete denial, owner recovery.');
})().catch(err => { console.error(err); process.exit(1); });
