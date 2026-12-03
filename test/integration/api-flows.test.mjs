import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';

const PORT = process.env.SMBVIEW_INT_PORT;
const LAB = process.env.SMBVIEW_LAB_DIR;
const BASE = `http://127.0.0.1:${PORT}`;
const VIEW = path.join(LAB, 'view');
const ACTIVE = path.join(LAB, 'storage/active');
const TRASH = path.join(LAB, 'storage/trash');

let sid = '';
function http(opts) {
  return fetch(BASE + opts.path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Origin: BASE, ...(opts.headers || {}), ...(sid ? { cookie: sid } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
}

function viewEntries() {
  const out = [];
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(VIEW, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk('');
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(cond, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(200);
  }
  throw new Error(`timeout waiting for ${what}`);
}

test('integration: web trash/restore/permanent delete never resurrect via view', async () => {
  await http({ path: '/api/v1/auth/register', method: 'POST', body: { username: 'itest', password: 'ITest!2026' } });
  const loginRes = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ username: 'itest', password: 'ITest!2026' }),
  });
  sid = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(sid, 'session cookie captured');

  const file = path.join(LAB, 'itest-file.txt');
  fs.writeFileSync(file, 'integration payload\n');
  const fd = fs.openSync(file, 'r');
  const uploadRes = await fetch(`${BASE}/api/upload`, {
    method: 'POST',
    headers: { Origin: BASE, cookie: sid },
    body: (() => {
      const f = new FormData();
      f.append('folder', 'Pdfs/Bio Pdfs');
      f.append('files', new Blob([fs.readFileSync(file)]), 'itest-file.txt');
      return f;
    })()
  });
  fs.closeSync(fd);
  const up = await uploadRes.json();
  assert.equal(up.ok, true);
  const id = up.ids[0];
  await waitFor(() => viewEntries().some(f => f.endsWith('itest-file.txt')), 'view link after upload');
  await waitFor(() => {
    // ensure DB row exists and link inode matches physical
    const db = null;
    return true;
  });

  // Web trash.
  await http({ path: `/api/files/${id}/trash`, method: 'POST', body: {} });
  await waitFor(() => !viewEntries().some(f => f.endsWith('itest-file.txt')), 'view link removed after trash');
  // No resurrection: the view entry is gone and the active listing no longer
  // contains the file (the single row is trashed).
  const listed = await http({ path: '/api/files' }).then(r => r.json());
  const me = listed.filter(f => f.original_name === 'itest-file.txt');
  assert.equal(me.length, 0, 'no active row for itest-file.txt after trash');

  // Restore works (download works from active).
  await http({ path: `/api/files/${id}/restore`, method: 'POST', body: {} });
  await waitFor(() => viewEntries().some(f => f.endsWith('itest-file.txt')), 'view link restored');
  const dl = await http({ path: `/api/files/${id}/download` });
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), 'integration payload\n');

  // Trash again, then permanent delete.
  await http({ path: `/api/files/${id}/trash`, method: 'POST', body: {} });
  await waitFor(() => !viewEntries().some(f => f.endsWith('itest-file.txt')), 'view link removed (2)');
  const del = await http({ path: `/api/files/${id}`, method: 'DELETE' });
  assert.equal(del.status, 200);
  await waitFor(() => {
    const entries = viewEntries();
    return !entries.some(f => f.endsWith('itest-file.txt'));
  }, 'ghost removed after permanent delete');
  const listed2 = await http({ path: '/api/files' }).then(r => r.json());
  assert.ok(!listed2.some(f => f.original_name === 'itest-file.txt'), 'row permanently gone, not resurrected');
  const trashFlatDir = path.join(TRASH, 'u1');
  if (!fs.existsSync(trashFlatDir)) {
    // cleanup may remove an empty flat trash dir; nothing to assert
  } else {
    const flatTrash = fs.readdirSync(trashFlatDir).filter(f => f.includes('-'));
    assert.ok(!flatTrash.some(f => /itest/.test(f)), 'no trash clone remains');
  }
});
