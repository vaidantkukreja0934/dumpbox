'use strict';

/**
 * Shared v1 response-envelope bridge for modules that register dual legacy/v1
 * routes. v1 callers must always receive { data } / { error: { code, message } }
 * bodies; the historic legacy handlers keep their plain shapes.
 */

function codeForStatus(status) {
  switch (status) {
    case 400: return 'INVALID_REQUEST';
    case 401: return 'UNAUTHENTICATED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    case 410: return 'GONE';
    case 413: return 'PAYLOAD_TOO_LARGE';
    case 429: return 'TOO_MANY_ATTEMPTS';
    case 500: return 'INTERNAL_ERROR';
    case 503: return 'SERVICE_UNAVAILABLE';
    default: return 'OPERATION_FAILED';
  }
}

function wrapV1Envelope() {
  return (req, res, next) => {
    // originalUrl survives route-mount prefixes that rewrite req.path/req.url.
    const original = String(req.originalUrl || req.url || '');
    if (!original.startsWith('/api/v1')) return next();
    const sendJson = res.json.bind(res);
    res.json = body => {
      if (body && typeof body === 'object') {
        if (Object.prototype.hasOwnProperty.call(body, 'data') ||
            (body.error && typeof body.error === 'object')) {
          return sendJson(body);
        }
        if (typeof body.error === 'string') {
          return sendJson({ error: { code: codeForStatus(res.statusCode), message: body.error } });
        }
        return sendJson({ data: body });
      }
      return sendJson(body);
    };
    next();
  };
}

function isV1Request(req) {
  return String(req.originalUrl || req.url || '').startsWith('/api/v1');
}

module.exports = { wrapV1Envelope, isV1Request, codeForStatus };
