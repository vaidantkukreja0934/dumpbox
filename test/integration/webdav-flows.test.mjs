import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PORT = process.env.SMBVIEW_INT_PORT || '39080';
const BASE = `http://127.0.0.1:${PORT}`;
const LAB = process.env.SMBVIEW_LAB_DIR;

async function api(p, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: BASE, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

function basicHeader(user, token) {
  return 'Basic ' + Buffer.from(`${user}:${token}`).toString('base64');
}

test('WebDAV PROPFIND reports D:displayname and GET/MOVE round-trip', async () => {
  const user = 'wdtest';
  const pass = 'WdOnly!2026';
  const r = await api('/api/v1/auth/register', { method: 'POST', body: { username: user, password: pass } });
  assert.ok([200, 201].includes(r.status), `register status ${r.status}`);

  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ username: user, password: pass }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const upload = await fetch(`${BASE}/api/upload`, {
    method: 'POST',
    headers: { Origin: BASE, Cookie: cookie },
    body: (() => {
      const fd = new FormData();
      fd.append('folder', 'Pdfs/Bio Pdfs');
      fd.append('files', new Blob(['webdav payload\n'], { type: 'text/plain' }), 'wd-notes.txt');
      return fd;
    })(),
  });
  assert.ok([200, 201].includes(upload.status), `upload status ${upload.status}`);
  const uploadJson = await upload.json();
  assert.ok(Array.isArray(uploadJson.ids) && uploadJson.ids.length === 1, 'upload returns id');

  const cred = await api('/api/webdav/credentials', { method: 'POST', headers: { Cookie: cookie } });
  assert.ok([200, 201].includes(cred.status), `cred status ${cred.status}: ${cred.text}`);
  const { token, username } = cred.json;
  assert.equal(username, user);
  const auth = basicHeader(username, token);

  // PROPFIND depth 1 on the parent folder: displayname must be present and
  // equal to the original upload name (not the stored physical name).
  const propfind = await fetch(`${BASE}/webdav/Pdfs/Bio%20Pdfs/`, {
    method: 'PROPFIND',
    headers: { Authorization: auth, Depth: '1' },
  });
  assert.equal(propfind.status, 207);
  const body = await propfind.text();
  assert.match(body, /<D:displayname>wd-notes\.txt<\/D:displayname>/, 'displayname honours original name');
  assert.doesNotMatch(body, /<D:displayname>\d{13}-[a-z0-9]{10,20}-[a-f0-9]{10}\.txt<\/D:displayname>/, 'no stored name leaked in displayname');

  // GET the file bytes.
  const get = await fetch(`${BASE}/webdav/Pdfs/Bio%20Pdfs/wd-notes.txt`, {
    headers: { Authorization: auth },
  });
  assert.equal(get.status, 200);
  assert.equal(await get.text(), 'webdav payload\n');

  // MOVE (same folder, new name) must succeed and the new name must show up.
  const moved = await fetch(`${BASE}/webdav/Pdfs/Bio%20Pdfs/wd-notes.txt`, {
    method: 'MOVE',
    headers: { Authorization: auth, Destination: `${BASE}/webdav/Pdfs/Bio%20Pdfs/wd-moved.txt` },
  });
  assert.ok([201, 204].includes(moved.status), `MOVE status ${moved.status}`);
  const movedGet = await fetch(`${BASE}/webdav/Pdfs/Bio%20Pdfs/wd-moved.txt`, {
    headers: { Authorization: auth },
  });
  assert.equal(movedGet.status, 200);
  assert.equal(await movedGet.text(), 'webdav payload\n');
  const gone = await fetch(`${BASE}/webdav/Pdfs/Bio%20Pdfs/wd-notes.txt`, {
    headers: { Authorization: auth },
  });
  assert.equal(gone.status, 404);

  // The DB row and the SMB view must reflect the move (same stored physical
  // identity, new logical name and folder).
  if (LAB) {
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(path.join(LAB, 'db/dumpbox.db'), { readonly: true });
    const movedRow = db.prepare("SELECT * FROM files WHERE original_name = 'wd-moved.txt'").get();
    assert.ok(movedRow, 'row renamed in DB');
    const stored = movedRow.stored_name;
    assert.match(stored, /^\d{13}-[a-z0-9]{10,20}-[a-f0-9]{10}\.txt$/, 'stored name unchanged pattern');
    const phys = path.join(LAB, 'storage/active', `u${movedRow.user_id}`, 'FILES/Pdfs/Bio Pdfs', stored);
    assert.ok(fs.existsSync(phys), 'physical file exists at same stored name');
    const viewLink = path.join(LAB, 'view', `u${movedRow.user_id}`, 'FILES/Pdfs/Bio Pdfs/wd-moved.txt');
    const deadline = Date.now() + 25000;
    while (!fs.existsSync(viewLink) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
    }
    assert.ok(fs.existsSync(viewLink), 'view hardlink created for moved file');
    const sameInode = fs.statSync(phys).ino === fs.statSync(viewLink).ino;
    assert.ok(sameInode, 'view link and physical share inode');
    db.close();
  }
});

async function davSetup(user, pass) {
  await api('/api/v1/auth/register', { method: 'POST', body: { username: user, password: pass } });
  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ username: user, password: pass }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const upload = async (folder, name, blob) => {
    const res = await fetch(`${BASE}/api/upload`, {
      method: 'POST',
      headers: { Origin: BASE, Cookie: cookie },
      body: (() => {
        const fd = new FormData();
        fd.append('folder', folder);
        fd.append('files', new Blob([blob], { type: 'application/octet-stream' }), name);
        return fd;
      })(),
    });
    assert.ok([200, 201].includes(res.status), `upload ${name} status ${res.status}`);
    return (await res.json()).ids[0];
  };
  const cred = await api('/api/webdav/credentials', { method: 'POST', headers: { Cookie: cookie } });
  assert.ok([200, 201].includes(cred.status));
  return { cookie, auth: basicHeader(cred.json.username, cred.json.token), upload };
}

async function waitFor(check, ms = 25000) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`waitFor timeout; last=${JSON.stringify(last)}`);
}

async function rowDb() {
  const Database = (await import('better-sqlite3')).default;
  return new Database(path.join(LAB, 'db/dumpbox.db'), { readonly: true });
}

test('WebDAV cross-folder MOVE stays at destination after repeated SMB view syncs', async () => {
  const { auth, upload } = await davSetup('wdcross', 'WdCross!2026');
  const id = await upload('Pdfs', 'wd-cross-file.txt', 'cross-folder payload\n');
  await upload('Pdfs/Bio Pdfs', 'wd-dirseed.txt', 'dirseed\n');

  const src = `${BASE}/webdav/Pdfs/wd-cross-file.txt`;
  const dst = `${BASE}/webdav/Pdfs/Bio%20Pdfs/wd-cross-file.txt`;
  const moved = await fetch(src, { method: 'MOVE', headers: { Authorization: auth, Destination: dst } });
  assert.ok([201, 204].includes(moved.status), `MOVE ${moved.status}`);

  const seed = await rowDb();
  const seedRow = seed.prepare('SELECT * FROM files WHERE id=?').get(id);
  seed.close();
  const uid = `u${seedRow.user_id}`;
  const viewOld = path.join(LAB, 'view', uid, 'FILES/Pdfs/wd-cross-file.txt');
  const viewNew = path.join(LAB, 'view', uid, 'FILES/Pdfs/Bio Pdfs/wd-cross-file.txt');

  await waitFor(() => fs.existsSync(viewNew) && !fs.existsSync(viewOld));

  // Samples over several seconds: the row must stay at the destination and
  // the old alias must never be recreated.
  for (let i = 0; i < 4; i++) {
    const db = await rowDb();
    const row = db.prepare('SELECT * FROM files WHERE id=?').get(id);
    db.close();
    assert.equal(row.folder, 'Pdfs/Bio Pdfs', 'row folder stays at destination');
    assert.equal(row.original_name, 'wd-cross-file.txt');
    assert.ok(!fs.existsSync(viewOld), 'stale alias stays gone');
    assert.ok(fs.existsSync(viewNew), 'destination view link persists');
    await new Promise(r => setTimeout(r, 1500));
  }

  const db = await rowDb();
  const row = db.prepare('SELECT * FROM files WHERE id=?').get(id);
  db.close();
  const phys = path.join(LAB, 'storage/active', `u${row.user_id}`, 'FILES/Pdfs/Bio Pdfs', row.stored_name);
  assert.ok(fs.existsSync(phys), 'physical file at destination folder');
  assert.equal(fs.statSync(phys).ino, fs.statSync(viewNew).ino, 'view and physical share inode');
  assert.equal(fs.readFileSync(phys, 'utf8'), 'cross-folder payload\n', 'contents unchanged');
});

test('WebDAV same-folder rename clears stale view alias and keeps canonical', async () => {
  const { auth, upload } = await davSetup('wdren', 'WdRen!2026');
  const id = await upload('Pdfs', 'wd-rename.txt', 'rename payload\n');

  const src = `${BASE}/webdav/Pdfs/wd-rename.txt`;
  const dst = `${BASE}/webdav/Pdfs/wd-renamed.txt`;
  const moved = await fetch(src, { method: 'MOVE', headers: { Authorization: auth, Destination: dst } });
  assert.ok([201, 204].includes(moved.status), `MOVE ${moved.status}`);

  const seed = await rowDb();
  const seedRow = seed.prepare('SELECT * FROM files WHERE id=?').get(id);
  seed.close();
  const uid = `u${seedRow.user_id}`;
  const viewOld = path.join(LAB, 'view', uid, 'FILES/Pdfs/wd-rename.txt');
  const viewNew = path.join(LAB, 'view', uid, 'FILES/Pdfs/wd-renamed.txt');
  await waitFor(() => fs.existsSync(viewNew) && !fs.existsSync(viewOld));

  for (let i = 0; i < 3; i++) {
    const db = await rowDb();
    const row = db.prepare('SELECT * FROM files WHERE id=?').get(id);
    db.close();
    assert.equal(row.original_name, 'wd-renamed.txt', 'name stays renamed');
    assert.equal(row.folder, 'Pdfs');
    assert.ok(!fs.existsSync(viewOld), 'old alias stays gone');
    assert.ok(fs.existsSync(viewNew), 'canonical link persists');
    await new Promise(r => setTimeout(r, 1500));
  }

  const db = await rowDb();
  const row = db.prepare('SELECT * FROM files WHERE id=?').get(id);
  db.close();
  const phys = path.join(LAB, 'storage/active', `u${row.user_id}`, 'FILES/Pdfs', row.stored_name);
  assert.equal(fs.statSync(phys).ino, fs.statSync(viewNew).ino, 'view and physical share inode');
  assert.equal(fs.readFileSync(phys, 'utf8'), 'rename payload\n', 'contents unchanged');
});
