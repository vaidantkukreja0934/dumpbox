'use strict';

const { createUploadQuotaMiddleware } = require('./quota');
const { commitUploadedFiles } = require('./file-upload');
const { createManagedFileStore } = require('./managed-file-store');
const { createUploadRequestService } = require('./upload-request-service');
const { verifyStoredPassword } = require('./password-verification');

const escapeForScript = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

function uploadRequestsDomain({ app, db, auth, bcrypt, upload, ACTIVE, throttle, publicUploadThrottle, audit, uploadMaxBytes, uniqueStoredName }) {
  const requestUserId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
  const files = createManagedFileStore({ activeRoot: ACTIVE });
  const auditEvent = (req, event) => {
    if (typeof audit?.record !== 'function') throw Object.assign(new Error('Security audit service is unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE' });
    try { return audit.record(req, event); }
    catch (cause) { throw Object.assign(new Error('Security audit service is unavailable', { cause }), { status: 503, code: 'AUDIT_UNAVAILABLE' }); }
  };
  const uploadRequestService = createUploadRequestService({ db, bcrypt, audit });
  const reserveUploadQuota = createUploadQuotaMiddleware(db, {
    userId: req => req.uploadRequest?.user_id,
    operation: 'public-upload-link',
    maxBodyBytes: Number(uploadMaxBytes) * 50 + 1024 * 1024
  });
  const tokenPattern = /^[A-Za-z0-9_-]{40,60}$/;
  const publicRow = token => db.prepare(`SELECT r.*,u.enabled FROM upload_requests r JOIN users u ON u.id=r.user_id WHERE r.token=?`).get(token);
  const activeRow = token => {
    if (!tokenPattern.test(String(token || ''))) return null;
    const row = publicRow(token);
    if (!row || row.revoked_at || !row.enabled || Date.parse(row.expires_at) <= Date.now()) return null;
    return row;
  };

  function passwordGate(req, res, next) {
    const row = activeRow(req.params.token);
    if (!row) return res.status(404).json({ error: 'Upload link not found or expired' });
    if (!row.password_hash) { req.uploadRequest = row; return next(); }
    const attempt = throttle.check(`upload-request:${row.id}:${req.ip}`);
    if (attempt.blocked) {
      res.set('Retry-After', String(attempt.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many password attempts. Try again later.' });
    }
    const password = req.get('X-Upload-Password');
    verifyStoredPassword(bcrypt, password, row.password_hash).then(ok => {
      if (!ok) {
        throttle.recordFailure(attempt.bucket);
        try {
          auditEvent(req, { action: 'upload_request.password', targetType: 'upload_request', targetId: row.id, result: 'failure' });
        } catch (error) {
          console.error('[DumpBox upload requests] Password failure audit could not be recorded:', error.message);
          return res.status(503).json({ error: 'Security audit is temporarily unavailable', code: 'AUDIT_UNAVAILABLE' });
        }
        return res.status(401).json({ error: 'Incorrect upload password' });
      }
      throttle.recordSuccess(attempt.bucket);
      req.uploadRequest = row;
      next();
    }).catch(() => res.status(500).json({ error: 'Could not verify upload password' }));
  }

  function publicUploadRateLimit(req, res, next) {
    const row = activeRow(req.params.token);
    if (!row) return res.status(404).json({ error: 'Upload link not found or expired' });
    if (typeof publicUploadThrottle?.consumeAttempt !== 'function') {
      return res.status(503).json({ error: 'Upload rate limiting is unavailable', code: 'RATE_LIMIT_UNAVAILABLE' });
    }
    let attempt;
    try { attempt = publicUploadThrottle.consumeAttempt(`public-upload:${row.id}:${req.ip}`); }
    catch (error) {
      console.error('[DumpBox upload requests] Rate-limit state unavailable:', String(error.message || error).slice(0, 160));
      return res.status(503).json({ error: 'Upload rate limiting is unavailable', code: 'RATE_LIMIT_UNAVAILABLE' });
    }
    if (attempt.blocked) {
      res.set('Retry-After', String(attempt.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many upload attempts. Try again later.', code: 'TOO_MANY_ATTEMPTS' });
    }
    next();
  }

  app.post('/api/upload-requests', auth, async (req, res) => {
    try {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const request = await uploadRequestService.create({ req, userId: requestUserId(req),
        expiresInHours: req.body?.expiresInHours ?? 24, password });
      const prefix = req.originalUrl.startsWith('/dumpbox/') ? '/dumpbox' : '';
      res.status(201).json({ request, url: `${prefix}/request/${request.token}` });
    } catch (error) {
      console.error('[DumpBox upload request create]', error.message);
      const status = error.status || 500;
      res.status(status).json({ error: status < 500 ? error.message : 'Could not create upload link', ...(error.code ? { code: error.code } : {}) });
    }
  });

  app.get('/api/upload-requests', auth, (req, res) => {
    try {
      const rows = db.transaction(() => {
        const visible = db.prepare(`SELECT id,token,created_at,expires_at,password_hash,revoked_at FROM upload_requests WHERE user_id=? ORDER BY created_at DESC`).all(requestUserId(req));
        auditEvent(req, { action: 'upload_request.list', targetType: 'upload_request', result: 'success' });
        return visible;
      }).immediate();
      const prefix = req.originalUrl.startsWith('/dumpbox/') ? '/dumpbox' : '';
      res.set('Cache-Control', 'private, no-store').json({ requests: rows.map(row => ({ id: row.id, token: row.token, url: `${prefix}/request/${row.token}`, createdAt: row.created_at, expiresAt: row.expires_at, passwordRequired: !!row.password_hash, revoked: !!row.revoked_at })) });
    } catch (error) {
      res.status(error.status || 503).set('Cache-Control', 'no-store').json({ error: 'Could not load upload links', ...(error.code ? { code: error.code } : {}) });
    }
  });

  app.delete('/api/upload-requests/:id', auth, (req, res) => {
    try {
      const revoked = uploadRequestService.revoke({ req, userId: requestUserId(req), id: req.params.id });
      if (!revoked) return res.status(404).json({ error: 'Upload link not found' });
      res.json({ ok: true });
    } catch (error) {
      console.error('[DumpBox upload request revoke]', error.message);
      const status = error.status || 500;
      res.status(status).json({ error: status < 500 ? error.message : 'Could not revoke upload link', ...(error.code ? { code: error.code } : {}) });
    }
  });

  app.get(['/api/public/upload-requests/:token', '/api/v1/public/upload-requests/:token'], (req, res) => {
    const row = activeRow(req.params.token);
    if (!row) return res.status(404).json({ error: 'Upload link not found or expired' });
    res.set('Cache-Control', 'no-store').json({ ok: true, passwordRequired: !!row.password_hash, expiresAt: row.expires_at });
  });

  app.post(['/api/public/upload-requests/:token/files', '/api/v1/public/upload-requests/:token/files'], publicUploadRateLimit, passwordGate, reserveUploadQuota, (req, res, next) => {
    upload.array('files', 50)(req, res, error => {
      if (error) {
        const tooLarge = error.code === 'LIMIT_FILE_SIZE' || error.code === 'LIMIT_FILE_COUNT';
        return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Upload request exceeds the configured limit' : 'Invalid upload request' });
      }
      next();
    });
  }, (req, res) => {
    const uploaded = req.files || [];
    if (!uploaded.length) return res.status(400).json({ error: 'Choose at least one file' });
    let committed = false;
    try {
      // Recheck the bearer link after the upload finishes; it may have expired or been revoked meanwhile.
      const row = activeRow(req.params.token);
      if (!row || row.id !== req.uploadRequest.id) return res.status(410).json({ error: 'Upload link expired during upload' });
      const active = activeRow(req.params.token);
      if (!active || active.id !== req.uploadRequest.id || active.user_id !== row.user_id) return res.status(410).json({ error: 'Upload link expired during upload' });
      commitUploadedFiles({ db, managedFiles: files, userId: active.user_id,
        uploads: uploaded, folder: '', uniqueStoredName, reservation: req.dumpboxQuotaReservation || null,
        afterRowsInserted: () => auditEvent(req, { action: 'upload_request.upload', targetType: 'upload_request', targetId: active.id, actorUserId: active.user_id, result: 'success' }),
        beforeCommit: () => {
          const current = activeRow(req.params.token);
          if (!current || current.id !== req.uploadRequest.id || current.user_id !== row.user_id) {
            throw Object.assign(new Error('Upload link expired during upload'), { status: 410 });
          }
        } });
      if (req.dumpboxQuotaReservation) req.dumpboxQuotaReservationConsumed = true;
      committed = true;
      res.json({ ok: true, uploaded: uploaded.length });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save uploaded files', ...(error.code ? { code: error.code } : {}) });
      } finally {
      if (!committed) for (const file of uploaded) {
        try { require('node:fs').unlinkSync(files.resolve(file.filename, 'active')); }
        catch (error) { if (error.code !== 'ENOENT') console.error('[DumpBox upload request cleanup]', error.message); }
      }
    }
  });

  app.get('/request/:token', (req, res) => {
    if (!tokenPattern.test(String(req.params.token || ''))) return res.status(404).send('Upload link not found');
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" });
    res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Send files to DumpBox</title><style>*{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#17212b;font:16px system-ui,sans-serif;min-height:100vh;display:grid;place-items:center}.card{background:white;width:min(92vw,480px);padding:30px;border:1px solid #dce2e8;border-radius:18px;box-shadow:0 12px 40px #16283912}h1{font-size:25px;margin:0 0 8px}p{color:#52616e;line-height:1.5}input,button{width:100%;padding:12px;margin-top:12px;border:1px solid #c8d2dc;border-radius:9px;font:inherit}button{background:#175cd3;color:white;border:0;font-weight:650;cursor:pointer}button:disabled{opacity:.55}#status{min-height:24px;color:#334155}</style><main class="card"><h1>Send files to DumpBox</h1><p>This private upload page only accepts files for the recipient. It does not provide access to their files.</p><p id="expiry"></p><form id="form"><label id="passwordLabel" hidden>Password<input id="password" type="password" autocomplete="current-password"></label><label>Choose files<input id="files" type="file" multiple required></label><button id="send">Send files</button></form><p id="status" role="status"></p></main><script>const token=${escapeForScript(req.params.token)},prefix=location.pathname.startsWith('/dumpbox/')?'/dumpbox':'';const form=document.querySelector('#form'),status=document.querySelector('#status'),button=document.querySelector('#send');fetch(prefix+'/api/public/upload-requests/'+token).then(async r=>{const j=await r.json();if(!r.ok)throw Error(j.error||'This link is unavailable');document.querySelector('#passwordLabel').hidden=!j.passwordRequired;document.querySelector('#expiry').textContent='Link expires '+new Date(j.expiresAt).toLocaleString()}).catch(e=>{form.hidden=true;status.textContent=e.message});form.addEventListener('submit',async e=>{e.preventDefault();const chosen=document.querySelector('#files').files;if(!chosen.length)return;button.disabled=true;status.textContent='Uploading…';const data=new FormData();for(const file of chosen)data.append('files',file);try{const r=await fetch(prefix+'/api/public/upload-requests/'+token+'/files',{method:'POST',headers:{'X-Upload-Password':document.querySelector('#password').value},body:data});const j=await r.json();if(!r.ok)throw Error(j.error||'Upload failed');form.reset();status.textContent='Files sent successfully.'}catch(error){status.textContent=error.message}finally{button.disabled=false}});</script></html>`);
  });
};

module.exports = uploadRequestsDomain;
module.exports.escapeForScript = escapeForScript;
