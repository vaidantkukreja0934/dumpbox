import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = process.env.SMBVIEW_INT_PORT;
const LAB = process.env.SMBVIEW_LAB_DIR;
const BASE = `http://127.0.0.1:${PORT}`;

let sid = '';
function http(opts) {
  return fetch(BASE + opts.path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Origin: BASE, ...(opts.headers || {}), ...(sid ? { cookie: sid } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
}

// The integration fixture only seeds the two SMB users; preview-flows needs
// its own account, so enroll it up front (ignore 409 if already present).
await fetch(`${BASE}/api/v1/auth/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: BASE },
  body: JSON.stringify({ username: 'pvuser', password: 'PV!2026-Authenticated' }),
});

function buildPdfBytes(text = 'Hello DumpBox') {
  // Minimal but structurally valid one-page PDF with a correct xref table.
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${46 + Buffer.byteLength(text)} >>\nstream\nBT /F1 24 Tf 72 720 Td (${text}) Tj ET\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ username, password }),
  });
  const c = res.headers.get('set-cookie') || '';
  assert.ok(c, 'session cookie');
  return c.split(';')[0];
}

async function uploadRaw(session, name, bytes, folder = 'Pdfs') {
  const fd = await fs.promises.open(path.join(LAB, `.pv-${name}`), 'w');
  await fd.writeFile(bytes);
  await fd.close();
  const res = await fetch(`${BASE}/api/upload`, {
    method: 'POST',
    headers: { Origin: BASE, cookie: session },
    body: (() => {
      const f = new FormData();
      f.append('folder', folder);
      f.append('files', new Blob([bytes]), name);
      return f;
    })(),
  });
  const j = await res.json();
  assert.equal(j.ok, true, `upload ${name} failed: ${JSON.stringify(j)}`);
  return j.ids[0];
}

test('preview: unauthenticated requests are rejected', async () => {
  const no = await fetch(`${BASE}/api/files/1/preview`);
  assert.equal(no.status, 401);
  const dl = await fetch(`${BASE}/api/files/1/download`);
  assert.equal(dl.status, 401);
});

test('preview: real PDF inline headers, ranges and prefix routing', async () => {
  sid = await login('pvuser', 'PV!2026-Authenticated');
  const pdf = buildPdfBytes('Hello DumpBox preview');
  const id = await uploadRaw(sid, 'preview-real.pdf', pdf);

  // Unprefixed direct route.
  const r = await http({ path: `/api/files/${id}/preview` });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /^application\/pdf/);
  assert.match(r.headers.get('content-disposition') || '', /^inline; filename\*=UTF-8''preview-real\.pdf$/);
  assert.equal(r.headers.get('accept-ranges'), 'bytes');
  assert.equal(Number(r.headers.get('content-length')), pdf.length);
  const body = Buffer.from(await r.arrayBuffer());
  assert.deepEqual(body, pdf);

  // The SPA always calls /dumpbox/api/... (reverse proxy strips the prefix via
  // server.js). Verify the prefixed form routes identically when the request
  // reaches the app with the prefix intact.
  const p = await fetch(`${BASE}/dumpbox/api/files/${id}/preview`, { headers: { cookie: sid } });
  assert.equal(p.status, 200);
  assert.match(p.headers.get('content-type') || '', /^application\/pdf/);

  // Byte-range essential for PDF.js rendering.
  const rg = await fetch(`${BASE}/api/files/${id}/preview`, { headers: { cookie: sid, Range: 'bytes=0-15' } });
  assert.equal(rg.status, 206);
  assert.equal(rg.headers.get('content-range'), `bytes 0-15/${pdf.length}`);
  assert.equal(Number(rg.headers.get('content-length')), 16);
  assert.deepEqual(Buffer.from(await rg.arrayBuffer()), pdf.subarray(0, 16));
  const end = await fetch(`${BASE}/api/files/${id}/preview`, { headers: { cookie: sid, Range: `bytes=${pdf.length - 4}-` } });
  assert.equal(end.status, 206);
  assert.equal(end.headers.get('content-range'), `bytes ${pdf.length - 4}-${pdf.length - 1}/${pdf.length}`);

  // Invalid range -> 416 with correct Content-Range.
  const bad = await fetch(`${BASE}/api/files/${id}/preview`, { headers: { cookie: sid, Range: 'bytes=999999999-' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), `bytes */${pdf.length}`);

  // HEAD works.
  const head = await fetch(`${BASE}/api/files/${id}/preview`, { method: 'HEAD', headers: { cookie: sid } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(pdf.length));
});

test('preview: large media streams with ranges (no full buffering required)', async () => {
  const big = Buffer.alloc(20 * 1024 * 1024, 0xa5);
  big.write('%PDF-1.4', 0, 'utf8'); // keep pdf magic for the mime inferrer
  const id = await uploadRaw(sid, 'big-stream.pdf', big);
  const r = await http({ path: `/api/files/${id}/preview` });
  assert.equal(r.status, 200);
  assert.equal(Number(r.headers.get('content-length')), big.length);
  const first = await fetch(`${BASE}/api/files/${id}/preview`, { headers: { cookie: sid, Range: 'bytes=0-1023' } });
  assert.equal(first.status, 206);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), big.subarray(0, 1024));
});

test('preview: SVG carries a sandbox CSP and correct MIME', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text y="20">x</text></svg>');
  const id = await uploadRaw(sid, 'shape.svg', svg);
  const r = await http({ path: `/api/files/${id}/preview` });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /^image\/svg\+xml/);
  const csp = r.headers.get('content-security-policy') || '';
  assert.match(csp, /sandbox/);
  assert.match(csp, /default-src 'none'/);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), svg);
});

test('preview: plain text preview endpoint is inline, not executable HTML', async () => {
  const txt = Buffer.from('plain text preview body');
  const id = await uploadRaw(sid, 'readme.txt', txt);
  const r = await http({ path: `/api/files/${id}/preview` });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /^text\/plain/);
  assert.match(r.headers.get('content-disposition') || '', /^inline/);
  assert.equal(await r.text(), 'plain text preview body');
});
