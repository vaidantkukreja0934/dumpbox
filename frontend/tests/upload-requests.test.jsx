import { describe, it, expect, beforeAll } from 'vitest';
import { setupUsers } from './helpers/ownership.js';

let admin, A, B, anon;
beforeAll(async () => ({ admin, A, B, anon } = await setupUsers()));

const create = (client, body = {}) => client.request('POST', '/api/upload-requests', body);
const fileForm = (name, text, password = '') => {
  const boundary = `UploadRequest${Date.now()}${Math.random().toString(16).slice(2)}`;
  const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--${boundary}--\r\n`);
  return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, ...(password ? { 'X-Upload-Password': password } : {}) } };
};

describe('temporary public upload requests', () => {
  it('creates an expiring upload-only link, accepts files from a guest, and saves them for its owner', async () => {
    const made = await create(A.client, { expiresInHours: 6 });
    expect(made.status).toBe(201);
    expect(made.body.url).toMatch(/^\/request\/[\w-]{40,60}$/);
    const token = made.body.request.token;
    const meta = await anon.request('GET', `/api/public/upload-requests/${token}`);
    expect(meta.status).toBe(200);
    expect(meta.body.passwordRequired).toBe(false);

    const sent = await anon.request('POST', `/api/public/upload-requests/${token}/files`, undefined, fileForm('guest-send.txt', 'from guest'));
    expect(sent.status).toBe(200);
    expect(sent.body.uploaded).toBe(1);
    const ownFiles = await A.client.request('GET', '/api/files');
    expect(ownFiles.body.some(f => f.original_name === 'guest-send.txt')).toBe(true);
    const otherFiles = await B.client.request('GET', '/api/files');
    expect(otherFiles.body.some(f => f.original_name === 'guest-send.txt')).toBe(false);
  });

  it('protects links with an optional password and prevents password failures from uploading', async () => {
    const made = await create(A.client, { expiresInHours: 24, password: 'private-pass-123' });
    const token = made.body.request.token;
    const meta = await anon.request('GET', `/api/public/upload-requests/${token}`);
    expect(meta.body.passwordRequired).toBe(true);
    const denied = await anon.request('POST', `/api/public/upload-requests/${token}/files`, undefined, fileForm('must-not-save.txt', 'x', 'wrong-pass'));
    expect(denied.status).toBe(401);
    const allowed = await anon.request('POST', `/api/public/upload-requests/${token}/files`, undefined, fileForm('password-send.txt', 'sent', 'private-pass-123'));
    expect(allowed.status).toBe(200);
  });

  it('lets only the owner list and revoke their upload links', async () => {
    const made = await create(A.client);
    const token = made.body.request.token;
    const listed = await A.client.request('GET', '/api/upload-requests');
    expect(listed.body.requests.some(r => r.token === token)).toBe(true);
    expect((await B.client.request('DELETE', `/api/upload-requests/${made.body.request.id}`)).status).toBe(404);
    expect((await A.client.request('DELETE', `/api/upload-requests/${made.body.request.id}`)).status).toBe(200);
    expect((await anon.request('GET', `/api/public/upload-requests/${token}`)).status).toBe(404);
  });

  it('serves a standalone, upload-only page rather than the private file dashboard', async () => {
    const made = await create(A.client);
    const page = await anon.request('GET', made.body.url);
    expect(page.status).toBe(200);
    expect(page.body.toString()).toContain('Send files to DumpBox');
    expect(page.body.toString()).toContain('does not provide access to their files');
  });
});
