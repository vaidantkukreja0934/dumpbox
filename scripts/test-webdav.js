'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.DUMPBOX_TEST_BASE || 'http://127.0.0.1:3072';
const USERNAME = process.env.DUMPBOX_TEST_USER || 'tester';
const PASSWORD = process.env.DUMPBOX_TEST_PASSWORD || 'pw-tester-123';

let cookie = '';
const j = async (path, options = {}) => {
  const headers = { ...(options.headers || {}) };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, { ...options, headers, redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return res;
};

const basic = (username, token) => 'Basic ' + Buffer.from(`${username}:${token}`).toString('base64');

async function main() {
  // Sign in as the isolated tester (admin).
  const login = await j('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD })
  });
  assert.equal(login.status, 200, 'login expected 200');

  // Create a WebDAV credential.
  const created = await j('/api/v1/webdav/credentials', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ label: 'isolated-test' })
  });
  assert.equal(created.status, 201, 'credential create expected 201');
  const body = await created.json();
  const payload = body.data || body;
  assert.ok(payload.token && payload.username, 'credential returns token+username');
  const credUser = payload.username;

  // The create response does not carry the credential id; find it via the list.
  const list = await j('/api/v1/webdav/credentials');
  assert.equal(list.status, 200, 'credential list expected 200');
  const listBody = await list.json();
  const listPayload = listBody.data || listBody;
  const credentials = Array.isArray(listPayload) ? listPayload : (Array.isArray(listPayload.credentials) ? listPayload.credentials : []);
  assert.ok(credentials.length >= 1, 'created credential appears in list');
  const credId = credentials.find(c => c.label === 'isolated-test')?.id || credentials[0].id;
  assert.ok(Number.isSafeInteger(Number(credId)), 'credential has an id');

  const authHeader = basic(credUser, payload.token);

  // Anonymous is refused.
  const anon = await fetch(BASE + '/webdav/', { redirect: 'manual' });
  assert.ok([401, 403].includes(anon.status), `anonymous expected 401/403, got ${anon.status}`);

  const wd = async (path, options = {}) => {
    const headers = { authorization: authHeader, ...(options.headers || {}) };
    return fetch(BASE + '/webdav' + path, { ...options, headers, redirect: 'manual' });
  };

  // A burst of bad credentials must not lock out a later correct one from the
  // same IP. GVFS retries with a stale password, which can trip the per-IP
  // throttle; authenticating first lets the valid token through and clears the
  // block, while invalid attempts stay rejected (401, or 429 once blocked).
  const badAuth = basic(credUser, 'definitely-invalid-token');
  let sawThrottle = false;
  for (let i = 0; i < 11; i++) {
    const bad = await fetch(BASE + '/webdav/', {
      method: 'PROPFIND', headers: { authorization: badAuth, depth: '0' }, redirect: 'manual'
    });
    assert.ok([401, 429].includes(bad.status), `invalid auth expected 401/429, got ${bad.status}`);
    if (bad.status === 429) {
      sawThrottle = true;
      assert.match(bad.headers.get('retry-after') || '', /^\d+$/, '429 must carry numeric Retry-After');
      assert.ok((await bad.text()).includes('device password'), '429 body must explain the credential problem');
    }
  }
  assert.equal(sawThrottle, true, 'bad-credential burst should trip the throttle');
  const validAfterBlock = await wd('/', { method: 'PROPFIND', headers: { depth: '0' } });
  assert.equal(validAfterBlock.status, 207, 'valid credential must still work after an IP throttle block');

  // PROPFIND on root.
  const propfind = await wd('/', { method: 'PROPFIND', headers: { depth: '1' } });
  assert.equal(propfind.status, 207, 'root PROPFIND expected 207');

  // RFC 4918 hrefs must match the public URL prefix. Behind the documented
  // /dumpbox reverse proxy, GVFS/Nemo rejects a bare /webdav/ href as a bogus
  // redirect and reports "Verify your details" / "Multi-Status".
  const propfindViaProxy = await fetch(BASE + '/dumpbox/webdav/', {
    method: 'PROPFIND', headers: { authorization: authHeader, depth: '0', 'x-forwarded-prefix': '/dumpbox' }, redirect: 'manual'
  });
  assert.equal(propfindViaProxy.status, 207, 'proxied root PROPFIND expected 207');
  const proxiedBody = await propfindViaProxy.text();
  assert.match(proxiedBody, /<D:href>\/dumpbox\/webdav\/<\/D:href>/,
    'proxied PROPFIND root href must include the public /dumpbox prefix');
  const directBody = await propfind.clone().text();
  assert.match(directBody, /<D:href>\/webdav\/<\/D:href>/,
    'direct PROPFIND must keep unprefixed /webdav href');

  // Virtual roots: the collection root lists exactly DUMP + FILES, and both
  // roots are immutable through every mutating method (children stay usable).
  const rootBody = await (await wd('/', { method: 'PROPFIND', headers: { depth: '1' } })).text();
  assert.match(rootBody, /<D:href>\/webdav\/DUMP\/<\/D:href>/, 'root must expose DUMP');
  assert.match(rootBody, /<D:href>\/webdav\/FILES\/<\/D:href>/, 'root must expose FILES');
  assert.ok(!rootBody.includes('@dump'), 'internal @dump path must never leak into WebDAV');

  const rootMutations = [
    ['DELETE', '/'], ['DELETE', '/DUMP/'], ['DELETE', '/FILES/'],
    ['MKCOL', '/DUMP/'], ['MKCOL', '/FILES/'],
    ['PUT', '/DUMP/'], ['PUT', '/FILES/'],
    ['MOVE', '/DUMP/', { destination: '/webdav/FILES/' }],
    ['COPY', '/FILES/', { destination: '/webdav/DUMP/' }],
    ['MOVE', '/DUMP/', { destination: '/webdav/DUMP/renamed' }],
  ];
  for (const [verb, target, extra = {}] of rootMutations) {
    const res = await wd(target, { method: verb, ...extra });
    assert.ok(res.status >= 400, `${verb} on virtual root ${target} must be rejected, got ${res.status}`);
  }
  // Mutation targets aimed AT a root from a child must also be rejected.
  const mkcolSource = `root-src-${Date.now()}`;
  assert.equal((await wd('/' + mkcolSource, { method: 'MKCOL' })).status, 201, 'setup: create a child for root-target test');
  for (const verb of ['MOVE', 'COPY']) {
    const res = await wd('/' + mkcolSource, { method: verb, headers: { destination: '/webdav/FILES/' } });
    assert.ok(res.status >= 400, `${verb} child onto FILES root must be rejected, got ${res.status}`);
  }
  assert.equal((await wd('/' + mkcolSource, { method: 'DELETE' })).status, 204, 'cleanup test child');
  const afterRootMutations = await (await wd('/', { method: 'PROPFIND', headers: { depth: '1' } })).text();
  assert.match(afterRootMutations, /<D:href>\/webdav\/DUMP\/<\/D:href>/, 'DUMP root still present after mutation attempts');
  assert.match(afterRootMutations, /<D:href>\/webdav\/FILES\/<\/D:href>/, 'FILES root still present after mutation attempts');

  // Ordinary nested children remain manageable (create -> delete -> Trash).
  const nested = await wd('/FILES/root-child-probe.txt', { method: 'PUT', body: 'child' });
  assert.ok([201, 204].includes(nested.status), 'nested PUT under FILES allowed');
  assert.equal((await wd('/FILES/root-child-probe.txt', { method: 'DELETE' })).status, 204, 'nested DELETE under FILES allowed');

  // MKCOL + PUT + GET round-trip.
  const folder = `folder-${Date.now()}`;
  const mkcol = await wd('/' + folder, { method: 'MKCOL' });
  assert.equal(mkcol.status, 201, `MKCOL expected 201, got ${mkcol.status}`);
  // An MKCOL folder must be mirrored physically; otherwise the reconciler
  // prunes the empty folder row and SMB/WebDAV/website disagree.
  const storageDir = process.env.DUMPBOX_STORAGE_DIR;
  if (storageDir) {
    assert.ok(fs.existsSync(path.join(storageDir, 'active', 'u1', 'FILES', folder)),
      'MKCOL created a physical directory for the new folder');
    const emptyName = 'empty-webdav';
    assert.equal((await wd(`/${folder}/${emptyName}/`, { method: 'MKCOL' })).status, 201);
    assert.ok(fs.existsSync(path.join(storageDir, 'active', 'u1', 'FILES', folder, emptyName)),
      'empty WebDAV folder is physically mirrored');
    const refreshedEmpty = await j('/api/folders?path=' + encodeURIComponent(folder));
    assert.equal(refreshedEmpty.status, 200, 'website folder list expected 200');
    assert.ok((await refreshedEmpty.text()).includes(emptyName), 'empty MKCOL folder survives reconciliation');
  }
  const put = await wd(`/${folder}/hello.txt`, { method: 'PUT', body: 'hello from webdav' });
  assert.ok([201, 204].includes(put.status), `PUT expected 201/204, got ${put.status}`);
  const get = await wd(`/${folder}/hello.txt`);
  assert.equal(get.status, 200, 'GET after PUT expected 200');
  assert.equal(await get.text(), 'hello from webdav', 'GET body matches PUT body');

  // Rename via MOVE.
  const move = await wd(`/${folder}/hello.txt`, { method: 'MOVE', headers: { destination: '/webdav/' + folder + '/renamed.txt' } });
  assert.equal(move.status, 201, `MOVE expected 201, got ${move.status}`);
  const oldGet = await wd(`/${folder}/hello.txt`);
  assert.equal(oldGet.status, 404, 'old name expected 404 after MOVE');
  const renamedGet = await wd(`/${folder}/renamed.txt`);
  assert.equal(renamedGet.status, 200, 'new name expected 200 after MOVE');

  // MOVE onto an existing destination defaults to overwrite (RFC 4918 T).
  await wd(`/${folder}/target.txt`, { method: 'PUT', body: 'old target' });
  const overwriteMove = await wd(`/${folder}/renamed.txt`, { method: 'MOVE', headers: { destination: '/webdav/' + folder + '/target.txt' } });
  assert.ok([201, 204].includes(overwriteMove.status), `overwrite MOVE expected 201/204, got ${overwriteMove.status}`);
  const overwritten = await wd(`/${folder}/target.txt`);
  assert.equal(overwritten.status, 200);
  assert.equal(await overwritten.text(), 'hello from webdav', 'MOVE overwrite replaced target contents');

  // Reverse-proxy prefix: the documented public URL is /dumpbox/webdav/...,
  // so a client's Destination header carries that prefix. It must be resolved
  // to the same backend share path instead of being rejected as 409.
  await wd(`/${folder}/prefixed.txt`, { method: 'PUT', body: 'prefixed payload' });
  const prefixedMove = await wd(`/${folder}/prefixed.txt`, {
    method: 'MOVE',
    headers: { destination: `${BASE}/dumpbox/webdav/${folder}/prefixed-moved.txt` }
  });
  assert.ok([201, 204].includes(prefixedMove.status), `prefixed MOVE expected 201/204, got ${prefixedMove.status}`);
  const prefixedGet = await wd(`/${folder}/prefixed-moved.txt`);
  assert.equal(prefixedGet.status, 200, 'prefixed MOVE destination expected 200');
  assert.equal(await prefixedGet.text(), 'prefixed payload', 'prefixed MOVE kept content');
  const prefixedCopy = await wd(`/${folder}/prefixed-moved.txt`, {
    method: 'COPY',
    headers: { destination: `${BASE}/dumpbox/webdav/${folder}/prefixed-copied.txt` }
  });
  assert.ok([201, 204].includes(prefixedCopy.status), `prefixed COPY expected 201/204, got ${prefixedCopy.status}`);
  const prefixedCopyGet = await wd(`/${folder}/prefixed-copied.txt`);
  assert.equal(prefixedCopyGet.status, 200, 'prefixed COPY destination expected 200');
  assert.equal(await prefixedCopyGet.text(), 'prefixed payload', 'prefixed COPY kept content');

  // Cross-storage consistency: what WebDAV writes must be what the website sees.
  const listAfterWebdav = await j('/api/v1/files');
  assert.equal(listAfterWebdav.status, 200, 'website list expected 200');
  const filesBody = await listAfterWebdav.json();
  const fileRows = filesBody.data || filesBody.items || [];
  if (!fileRows.some(f => f.name === 'target.txt')) {
    throw new Error('website list missing target.txt; names=' + JSON.stringify(fileRows.map(f => f.name)));
  }

  // LOCK / UNLOCK round-trip on a fresh resource.
  const lockable = `/${folder}/locked.txt`;
  await wd(lockable, { method: 'PUT', body: 'locked body' });
  const lockBody = '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
    '<D:locktype><D:write/></D:locktype><D:owner>isolated-test</D:owner></D:lockinfo>';
  const lock = await wd(lockable, { method: 'LOCK', headers: { depth: '0', timeout: 'Second-600', 'content-type': 'application/xml' }, body: lockBody });
  assert.equal(lock.status, 201, `LOCK expected 201, got ${lock.status}`);
  const lockToken = lock.headers.get('lock-token');
  assert.ok(lockToken && /^<opaquelocktoken:[A-Za-z0-9._:-]{16,200}>$/.test(lockToken), `LOCK returns an opaquelocktoken header, got ${lockToken}`);
  const lockedGet = await wd(lockable);
  assert.equal(lockedGet.status, 200, 'GET inside lock still allowed');
  const badUnlock = await wd(lockable, { method: 'UNLOCK', headers: { 'lock-token': 'urn:uuid:not-the-token' } });
  assert.ok([400, 409].includes(badUnlock.status), `UNLOCK with wrong token expected 400/409, got ${badUnlock.status}`);
  const unlock = await wd(lockable, { method: 'UNLOCK', headers: { 'lock-token': lockToken } });
  assert.equal(unlock.status, 204, `UNLOCK expected 204, got ${unlock.status}`);
  const afterUnlock = await wd(lockable);
  assert.equal(afterUnlock.status, 200);

  // Delete.
  const del = await wd(`/${folder}/target.txt`, { method: 'DELETE' });
  assert.equal(del.status, 204, `DELETE expected 204, got ${del.status}`);
  const afterDel = await wd(`/${folder}/target.txt`);
  assert.equal(afterDel.status, 404, 'deleted file expected 404');

  // A website upload must appear in WebDAV PROPFIND.
  const siteUpload = await j('/api/v1/files', {
    method: 'POST',
    headers: { origin: BASE },
    body: (() => {
      const fd = new FormData();
      fd.append('files', new Blob(['from the website'], { type: 'text/plain' }), 'site-upload.txt');
      return fd;
    })()
  });
  assert.equal(siteUpload.status, 201, 'website upload expected 201');
  const webdavAfterSite = await wd('/FILES/', { method: 'PROPFIND', headers: { depth: '1' } });
  const webdavAfterSiteText = await webdavAfterSite.text();
  if (webdavAfterSite.status !== 207 || !webdavAfterSiteText.includes('site-upload.txt')) {
    throw new Error('WebDAV FILES listing missing site-upload.txt; status=' + webdavAfterSite.status + ' body=' + webdavAfterSiteText.slice(0, 1200));
  }
  const siteGet = await wd('/FILES/site-upload.txt');
  assert.equal(siteGet.status, 200, 'WebDAV GET of website file expected 200');
  assert.equal(await siteGet.text(), 'from the website', 'bytes identical');

  // External SMB-style write (plain filesystem call) must reach WebDAV after
  // the website list endpoint runs its throttled, fingerprint-gated reconcile.
  if (storageDir) {
    const externalDir = path.join(storageDir, 'active', 'u1', 'FILES', `smb-created-${Date.now()}`);
    fs.mkdirSync(externalDir, { recursive: true, mode: 0o700 });
    const externalFile = path.join(externalDir, 'from-smb.txt');
    fs.writeFileSync(externalFile, 'written outside the app');
    // Reconciler deliberately defers files written in the last 2s (in-flight
    // SMB writes); age the fixture so it represents a completed upload.
    const old = new Date(Date.now() - 10000);
    fs.utimesSync(externalFile, old, old);
    {
      const dirName = path.basename(externalDir);
      // The reconciler is deliberately throttled (3s between on-demand scans),
      // and earlier assertions in this test consume one of those scans. Retry
      // with the observed cadence instead of assuming a single call suffices.
      let refreshed;
      let refreshedText = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        refreshed = await j('/api/folders?path=FILES'); // triggers reconciliation; FILES children live here
        refreshedText = await refreshed.text();
        if (refreshed.ok && refreshedText.includes(dirName)) break;
        await new Promise(resolve => setTimeout(resolve, 3200));
      }
      if (!refreshed.ok || !refreshedText.includes(dirName)) {
        throw new Error('website folders API missing external SMB folder: ' + refreshedText.slice(0, 800));
      }
      // WebDAV now exposes DUMP + FILES at the collection root; FILES children
      // (including SMB-created folders) live under /FILES/.
      const listing = await wd('/', { method: 'PROPFIND', headers: { depth: '1' } });
      const listingText = await listing.text();
      assert.equal(listing.status, 207, 'PROPFIND after external write expected 207');
      assert.ok(listingText.includes('DUMP') && listingText.includes('FILES'), 'PROPFIND root must list DUMP + FILES');
      const nested = await wd(`/FILES/${dirName}/`, { method: 'PROPFIND', headers: { depth: '1' } });
      assert.equal(nested.status, 207, 'PROPFIND on SMB-created folder expected 207');
      const nestedText = await nested.text();
      assert.ok(nestedText.includes('from-smb.txt'), 'WebDAV listing missing SMB-created file');
      const downloaded = await wd(`/FILES/${dirName}/from-smb.txt`);
      assert.equal(downloaded.status, 200, 'WebDAV GET of SMB-created file expected 200');
      assert.equal(await downloaded.text(), 'written outside the app', 'bytes identical');
    }

    // A nested DUMP folder written outside the app must keep its hierarchy in
    // the website API and be browsable/downloadable through WebDAV.
    const dumpLeaf = path.join(storageDir, 'active', 'u1', 'DUMP', `webdav-dump-${Date.now()}`, 'Inner');
    fs.mkdirSync(dumpLeaf, { recursive: true, mode: 0o700 });
    const dumpFile = path.join(dumpLeaf, 'from-smb-dump.txt');
    fs.writeFileSync(dumpFile, 'nested dump payload');
    fs.utimesSync(dumpFile, old, old);
    const dumpParentName = path.basename(path.dirname(dumpLeaf));
    let refreshedDump;
    let dumpText = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 3200));
      refreshedDump = await j('/api/folders?path=DUMP');
      dumpText = await refreshedDump.text();
      if (refreshedDump.ok && dumpText.includes(dumpParentName)) break;
    }
    assert.ok(refreshedDump.ok && dumpText.includes(dumpParentName),
      `website DUMP listing missing external nested folder: ${dumpText.slice(0, 400)}`);
    const dumpListing = await wd('/DUMP/', { method: 'PROPFIND', headers: { depth: '1' } });
    assert.equal(dumpListing.status, 207, 'PROPFIND on DUMP root expected 207');
    assert.ok((await dumpListing.text()).includes(dumpParentName), 'WebDAV DUMP listing missing nested folder');
    const dumpNested = await wd(`/DUMP/${dumpParentName}/`, { method: 'PROPFIND', headers: { depth: '1' } });
    assert.equal(dumpNested.status, 207, 'PROPFIND on nested DUMP folder expected 207');
    assert.ok((await dumpNested.text()).includes('Inner'), 'WebDAV nested DUMP listing missing inner folder');
    const dumpGet = await wd(`/DUMP/${dumpParentName}/Inner/from-smb-dump.txt`);
    assert.equal(dumpGet.status, 200, 'WebDAV GET of nested DUMP file expected 200');
    assert.equal(await dumpGet.text(), 'nested dump payload', 'nested DUMP bytes identical');
    // No manual cleanup: the isolated runner recreates this temp storage for
    // every suite, and deleting here would leave unreconciled ghost rows.
  }

  // Revoke the credential; Basic access must now fail.
  const revoke = await j(`/api/v1/webdav/credentials/${credId}`, { method: 'DELETE', headers: { origin: BASE } });
  assert.equal(revoke.status, 200, 'revoke expected 200');
  const revokedGet = await wd(`/${folder}/`);
  assert.equal(revokedGet.status, 401, 'revoked credential expected 401');

  console.log('WebDAV protocol tests passed: PROPFIND, MKCOL, PUT/GET, MOVE, overwrite MOVE, proxy-prefix MOVE/COPY + PROPFIND hrefs, LOCK/UNLOCK, DELETE, revoke enforcement, anonymous refusal.');
}

main().catch(error => { console.error(error); process.exit(1); });
