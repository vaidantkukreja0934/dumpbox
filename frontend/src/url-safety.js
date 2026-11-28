/** Decode a URL path segment without letting malformed encoding blank the app. */
export function safeDecodeSegment(segment) {
  try { return decodeURIComponent(segment); }
  catch { return String(segment || ''); }
}

/** Normalise a note link to an explicit safe scheme. */
export function normalizeNoteLink(input) {
  let value = String(input || '').trim();
  if (!value) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return /^(https?:|mailto:)/i.test(value) ? value : '__INVALID__';
  }
  if (!/^(\/|#)/.test(value)) value = `https://${value}`;
  return value;
}
