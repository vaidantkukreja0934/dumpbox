'use strict';

function classifyError(error) {
  if (error?.type === 'entity.parse.failed') return { status: 400, code: 'INVALID_JSON', message: 'Request body is not valid JSON' };
  if (error?.type === 'entity.too.large' || error?.code === 'LIMIT_FILE_SIZE' || error?.code === 'LIMIT_FIELD_VALUE') {
    return { status: 413, code: 'REQUEST_TOO_LARGE', message: 'Request exceeds the configured size limit' };
  }
  if (error?.code === 'LIMIT_FILE_COUNT' || error?.code === 'LIMIT_UNEXPECTED_FILE') {
    return { status: 400, code: 'INVALID_UPLOAD', message: 'Upload request contains an invalid file set' };
  }
  const status = Number(error?.status || error?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return { status, code: status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : 'REQUEST_REJECTED', message: 'Request could not be completed' };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'An internal error occurred' };
}

function createHttpErrorHandler({ logger = console } = {}) {
  return function httpErrorHandler(error, req, res, next) {
    if (res.headersSent) return next(error);
    const classified = classifyError(error);
    const requestId = typeof req.requestId === 'string' ? req.requestId : null;
    if (classified.status >= 500) {
      // Do not log paths, query strings, request bodies, or exception messages;
      // public share/device tokens can occur in those values.
      logger.error?.('[DumpBox request error]', {
        requestId,
        status: classified.status,
        errorType: String(error?.name || 'Error').slice(0, 80)
      });
    }
    const isV1 = String(req.path || '') === '/api/v1' || String(req.path || '').startsWith('/api/v1/');
    if (isV1) {
      res.set({ 'X-DumpBox-API-Version': '1', 'Cache-Control': 'private, no-store' });
      return res.status(classified.status).json({ error: {
        code: classified.code,
        message: classified.message,
        ...(requestId ? { requestId } : {})
      } });
    }
    res.set('Cache-Control', 'no-store');
    return res.status(classified.status).json({
      error: classified.message,
      ...(requestId ? { requestId } : {})
    });
  };
}

function mountApiNotFound(app) {
  app.use('/api/v1', (req, res) => {
    res.set({ 'X-DumpBox-API-Version': '1', 'Cache-Control': 'private, no-store' }).status(404).json({ error: {
      code: 'NOT_FOUND', message: 'API resource not found', ...(req.requestId ? { requestId: req.requestId } : {})
    } });
  });
  app.use('/api', (req, res) => {
    res.set('Cache-Control', 'no-store').status(404).json({
      error: 'API resource not found', ...(req.requestId ? { requestId: req.requestId } : {})
    });
  });
}

module.exports = { classifyError, createHttpErrorHandler, mountApiNotFound };
