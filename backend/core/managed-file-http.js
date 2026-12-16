'use strict';

/**
 * Active browser content must never run with application-origin privileges.
 * Pass this CSP on any untrusted file response that chooses its own MIME type.
 */
function activeContentCspForMime(mimeType) {
  const mime = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
  const active = /^(text\/html|application\/xhtml|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript|application\/ecmascript|text\/ecmascript|application\/x-javascript|text\/jscript|text\/vbscript|multipart\/x-mixed-replace|application\/pdf|application\/xml|text\/xml)$/.test(mime)
    || /^[a-z0-9.+-]+\/[a-z0-9.+-]+\+xml$/.test(mime);
  return active ? "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'" : null;
}

/**
 * Stream managed files from an already-opened, root-confined descriptor.
 * Express's path-based sendFile/download helpers reopen by pathname after
 * authorization, leaving a symlink-swap window between validation and open.
 */
// Single source for file validators: GET/HEAD and WebDAV PROPFIND must agree.
function weakEtagForStat(size, mtimeMs) {
  return `W/"${Number(size).toString(16)}-${Math.floor(Number(mtimeMs) || 0).toString(16)}"`;
}

function sendManagedFile(req, res, managedFiles, storedName, {
  area = 'active', filename, mimeType, inline = false,
  disposition = null, cacheControl = 'private, no-store', headers = {}, onOpen, openedStream = null, row = null
} = {}) {
  let stream = openedStream || (row
    ? managedFiles.createReadStreamOwned(row, { area })
    : managedFiles.createReadStream(storedName, { area }));
  const info = stream.dumpboxStat;
  const size = Number(info.size);
  const modified = info.mtime;
  const etag = weakEtagForStat(size, info.mtimeMs);
  const lastModified = modified.toUTCString();
  const name = typeof filename === 'string' && filename ? filename : storedName;
  const contentType = typeof mimeType === 'string' && /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(mimeType)
    ? mimeType : 'application/octet-stream';
  const openForRange = (start, end) => {
    stream.destroy();
    stream = row
      ? managedFiles.createReadStreamOwned(row, { area, start, end })
      : managedFiles.createReadStream(storedName, { area, start, end });
  };
  const abortStream = () => { if (stream && !stream.destroyed) stream.destroy(); };

  try {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'bytes',
      'ETag': etag,
      'Last-Modified': lastModified,
      ...headers
    });
    const contentDisposition = disposition || (inline ? 'inline' : 'attachment');
    if (contentDisposition === 'inline') res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
    else if (contentDisposition === 'attachment') res.attachment(name);
    res.type(contentType);

    if (req.fresh) {
      abortStream();
      return res.status(304).end();
    }

    let start = 0;
    let end = size - 1;
    let status = 200;
    const rangeHeader = req.get('Range');
    const ifRange = req.get('If-Range');
    let useRange = !!rangeHeader;
    if (useRange && ifRange) {
      const date = Date.parse(ifRange);
      useRange = (!etag.startsWith('W/') && ifRange === etag) ||
        (!Number.isNaN(date) && Math.floor(modified.getTime() / 1000) * 1000 <= date);
    }
    const ranges = useRange ? req.range(size, { combine: true }) : -2;
    if (ranges === -1) {
      abortStream();
      res.set('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
    if (Array.isArray(ranges) && ranges.length === 1) {
      ({ start, end } = ranges[0]);
      if (start < 0 || end < start || start >= size) {
        abortStream();
        res.set('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      end = Math.min(end, size - 1);
      status = 206;
      openForRange(start, end);
      res.set('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    const length = status === 206 ? end - start + 1 : size;
    res.set('Content-Length', String(length));
    if (typeof onOpen === 'function') onOpen();
    if (req.method === 'HEAD') {
      abortStream();
      return res.status(status).end();
    }
    stream.once('error', error => {
      console.error('[DumpBox managed file stream] Read failed:', String(error.message || error).slice(0, 200));
      if (!res.headersSent) res.status(500).end();
      else res.destroy(error);
    });
    res.once('close', abortStream);
    res.status(status);
    return stream.pipe(res);
  } catch (error) {
    abortStream();
    throw error;
  }
}

module.exports = { sendManagedFile, activeContentCspForMime, weakEtagForStat };
