'use strict';

function installMutationAudit({ app, db, audit }) {
  app.use((req, res, next) => {
    if (!audit || (req.originalUrl.startsWith('/api/v1/') && !req.apiV1Legacy)) return next();
    const auditUrl = req.apiV1Legacy ? req.url || req.originalUrl : req.originalUrl;
    const pathname = new URL(auditUrl, 'http://localhost').pathname.replace(/^\/dumpbox(?=\/|$)/, '') || '/';
    const method = req.method.toUpperCase();
    if (pathname.startsWith('/api/v1/')) return next();
    let event = null;
    let targetId = null;
    let bulkUpload = false;

    let match = /^\/api\/files\/(\d+)\/(rename|move|copy|trash|restore)$/.exec(pathname);
    if (match && method === 'POST') {
      targetId = match[1];
      event = { rename: 'file.rename', move: 'file.move', copy: 'file.copy', trash: 'file.trash', restore: 'file.restore' }[match[2]];
    } else if ((match = /^\/api\/files\/(\d+)$/.exec(pathname)) && method === 'DELETE') {
      targetId = match[1]; event = 'file.permanent_delete';
    } else if (method === 'POST' && pathname === '/api/trash/empty') {
      targetId = 'account'; event = 'trash.empty';
    } else if (method === 'POST' && pathname === '/api/upload') {
      targetId = 'pending'; event = 'file.upload'; bulkUpload = true;
    } else if (method === 'POST' && pathname === '/api/local-files/import') {
      targetId = 'pending'; event = 'file.import'; bulkUpload = true;
    } else if (method === 'POST' && pathname === '/api/folders') {
      targetId = null; event = 'folder.create';
    } else if ((match = /^\/api\/folders\/(\d+)$/.exec(pathname)) && method === 'DELETE') {
      targetId = match[1]; event = 'folder.delete';
    } else if ((match = /^\/api\/folders\/(\d+)\/(trash)$/.exec(pathname)) && method === 'POST') {
      targetId = match[1]; event = 'folder.trash';
    } else if ((match = /^\/api\/trash\/folders\/(\d+)\/restore$/.exec(pathname)) && method === 'POST') {
      targetId = match[1]; event = 'folder.restore';
    } else if ((match = /^\/api\/folders\/(\d+)\/(rename|move|copy)$/.exec(pathname)) && method === 'POST') {
      targetId = match[1]; event = `folder.${match[2]}`;
    }

    if (!event) return next();
    const write = (id, result) => {
      try {
        audit.record(req, {
          action: event,
          targetType: event.startsWith('folder.') ? 'folder' : event === 'trash.empty' ? 'user' : 'file',
          targetId: id == null ? null : String(id),
          result
        });
      } catch (error) {
        console.error('[DumpBox audit] Could not record file operation:', error.message);
      }
    };

    if (method === 'GET' || method === 'HEAD') {
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) write(targetId, 'success');
        else if (req.session?.user?.id) write(targetId, 'failure');
      });
    } else {
      const sendJson = res.json.bind(res);
      res.json = body => {
        if (res.statusCode >= 200 && res.statusCode < 300 && (body?.ok === true || body?.success === true)) {
          if (bulkUpload && Array.isArray(body.ids) && body.ids.length) {
            for (const id of body.ids) write(id, 'success');
          } else if (bulkUpload && Array.isArray(body.files) && body.files.length) {
            for (const file of body.files) write(file.id, 'success');
          } else if (bulkUpload && body.file?.id != null) {
            write(body.file.id, 'success');
          } else if (req.auditMutationHandled !== event) {
            let resolvedId = targetId === 'pending' || targetId == null || event.endsWith('.copy')
              ? body?.id ?? targetId
              : event === 'trash.empty' ? req.session?.user?.id : targetId;
            if (event === 'folder.copy' && db && typeof body?.path === 'string') {
              const copied = db.prepare('SELECT id FROM folders WHERE path=? AND user_id=?').get(body.path, req.session?.user?.id);
              if (copied) resolvedId = copied.id;
            }
            write(resolvedId, 'success');
          }
        } else if (res.statusCode >= 400 && req.session?.user?.id) {
          write(targetId === 'pending' ? null : targetId, 'failure');
        }
        return sendJson(body);
      };
    }
    next();
  });
}

module.exports = { installMutationAudit };
