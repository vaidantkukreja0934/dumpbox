'use strict';

/**
 * Per-user appearance profile and custom font storage.
 *
 * The profile is an opaque, size-capped JSON object produced by the frontend
 * appearance model. Keeping it opaque means new appearance controls do not
 * need a server change, while the cap and JSON validation keep malformed input
 * out of the database.
 *
 * Font binaries live under DATA/fonts/u<id>/ and are only served through the
 * authenticated route below, never from the public web root.
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const MAX_PROFILE_BYTES = 64 * 1024;
const MAX_FONT_BYTES = 5 * 1024 * 1024;
const MAX_FONTS = 12;
const FONT_ID = /^[a-z0-9]{4,12}$/;
const FONT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()\-]{0,59}$/u;
const FONT_EXT = { woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };

// The declared extension is only trusted after the file signature agrees.
function sniffExt(buffer) {
  if (buffer.length < 4) return null;
  const tag = buffer.toString('latin1', 0, 4);
  if (tag === 'wOF2') return 'woff2';
  if (tag === 'wOFF') return 'woff';
  if (tag === 'OTTO') return 'otf';
  if (buffer.readUInt32BE(0) === 0x00010000) return 'ttf';
  if (tag === 'true' || tag === 'typ1') return 'ttf';
  return null;
}

function cleanupUserFonts(dataDir, userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) return;
  try { fs.rmSync(path.join(dataDir, 'fonts', `u${id}`), { recursive: true, force: true }); } catch { /* best-effort */ }
}

module.exports = function appearanceDomain({ app, db, auth, audit, DATA, broadcast }) {
  const fontRoot = path.join(DATA, 'fonts');
  const userIdOf = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
  const read = db.prepare('SELECT profile,version,updated_at FROM user_appearance WHERE user_id=?');
  const write = db.prepare(`INSERT INTO user_appearance(user_id,profile,version,updated_at)
    VALUES(?,?,1,?)
    ON CONFLICT(user_id) DO UPDATE SET profile=excluded.profile,
      version=user_appearance.version+1, updated_at=excluded.updated_at`);
  const fonts = db.prepare('SELECT id,name,ext,size,created_at FROM user_fonts WHERE user_id=? ORDER BY created_at,id');
  const fontById = db.prepare('SELECT id,name,ext,size FROM user_fonts WHERE user_id=? AND id=?');
  const insertFont = db.prepare('INSERT INTO user_fonts(user_id,id,name,ext,size,created_at) VALUES(?,?,?,?,?,?)');
  const deleteFont = db.prepare('DELETE FROM user_fonts WHERE user_id=? AND id=?');

  const fontPath = (userId, id, ext) =>
    path.join(fontRoot, `u${userId}`, `${id}.${ext}`);

  function current(userId) {
    const row = read.get(userId);
    if (!row) return { profile: null, version: 0, updatedAt: null };
    let profile = null;
    try { profile = JSON.parse(row.profile); } catch { profile = null; }
    return { profile, version: row.version, updatedAt: row.updated_at };
  }

  app.get(['/api/appearance', '/api/v1/appearance'], auth, (req, res) => {
    const userId = userIdOf(req);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: 'Authentication required' });
    res.set('Cache-Control', 'private, no-store');
    res.json(current(userId));
  });

  app.put(['/api/appearance', '/api/v1/appearance'], auth, (req, res) => {
    const userId = userIdOf(req);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: 'Authentication required' });
    const profile = req.body?.profile;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      return res.status(400).json({ error: 'profile must be an object' });
    }
    const text = JSON.stringify(profile);
    if (Buffer.byteLength(text) > MAX_PROFILE_BYTES) {
      return res.status(413).json({ error: 'Appearance profile is too large' });
    }
    const expected = Number(req.body?.version);
    const before = current(userId);
    // Optimistic concurrency: a stale write is rejected so two devices cannot
    // silently clobber each other; the client adopts the returned profile.
    if (before.version > 0 && Number.isSafeInteger(expected) && expected !== before.version) {
      return res.status(409).json({ error: 'Appearance profile changed elsewhere', ...before });
    }
    const now = new Date().toISOString();
    write.run(userId, text, now);
    const saved = current(userId);
    audit?.record(req, { action: 'appearance.save', targetType: 'appearance', targetId: String(userId) });
    try { broadcast?.('appearance', userId); } catch { /* live updates are best-effort */ }
    res.json(saved);
  });

  app.get(['/api/appearance/fonts', '/api/v1/appearance/fonts'], auth, (req, res) => {
    const userId = userIdOf(req);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: 'Authentication required' });
    res.set('Cache-Control', 'private, no-store');
    res.json({
      fonts: fonts.all(userId).map(font => ({
        id: font.id,
        name: font.name,
        ext: font.ext,
        size: font.size,
        kind: 'file',
        url: `/api/appearance/fonts/${font.id}/file`
      }))
    });
  });

  // Font names are sent percent-encoded in a header so non-ASCII labels survive
  // without relying on multipart parsing.
  app.post(['/api/appearance/fonts', '/api/v1/appearance/fonts'], auth, express.raw({
    type: () => true,
    limit: MAX_FONT_BYTES
  }), (req, res) => {
    const userId = userIdOf(req);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: 'Authentication required' });
    const rawName = String(req.get('x-dumpbox-font-name') || '');
    let decodedName = '';
    try { decodedName = decodeURIComponent(rawName); } catch { decodedName = ''; }
    const name = decodedName.length > 200 ? '' : FONT_NAME.test(decodedName) ? decodedName : '';
    if (!name) return res.status(400).json({ error: 'Invalid font name' });
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!bytes.length) return res.status(400).json({ error: 'Font file is empty' });
    if (bytes.length > MAX_FONT_BYTES) return res.status(413).json({ error: 'Font file is larger than 5 MB' });
    const extFromName = name.split('.').pop()?.toLowerCase();
    const ext = sniffExt(bytes);
    if (!ext || ext !== extFromName) return res.status(400).json({ error: 'File content does not match a supported font type' });
    if (fonts.all(userId).length >= MAX_FONTS) return res.status(409).json({ error: `Only ${MAX_FONTS} uploaded fonts are allowed` });

    const id = require('node:crypto').randomBytes(6).toString('hex').slice(0, 8);
    if (!FONT_ID.test(id)) return res.status(500).json({ error: 'Could not allocate a font id' });
    const dir = path.join(fontRoot, `u${userId}`);
    const target = fontPath(userId, id, ext);
    const temp = path.join(dir, `.${id}.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, bytes, { mode: 0o600 });
      fs.renameSync(temp, target);
      insertFont.run(userId, id, name, ext, bytes.length, new Date().toISOString());
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* nothing to clean */ }
      try { fs.unlinkSync(target); } catch { /* nothing to clean */ }
      return res.status(500).json({ error: `Could not store font: ${error.message}` });
    }
    audit?.record(req, { action: 'appearance.font.upload', targetType: 'font', targetId: id });
    try { broadcast?.('appearance', userId); } catch { /* best-effort */ }
    res.status(201).json({ id, name, ext, size: bytes.length, kind: 'file', url: `/api/appearance/fonts/${id}/file` });
  });

  app.get(['/api/appearance/fonts/:id/file', '/api/v1/appearance/fonts/:id/file'], auth, (req, res) => {
    const userId = userIdOf(req);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: 'Authentication required' });
    if (!FONT_ID.test(String(req.params.id))) return res.status(404).json({ error: 'Font not found' });
    const row = fontById.get(userId, req.params.id);
    if (!row) return res.status(404).json({ error: 'Font not found' });
    const file = fontPath(userId, row.id, row.ext);
    res.set({
      'Content-Type': FONT_EXT[row.ext],
      'Content-Length': String(row.size),
      'Cache-Control': 'private, max-age=86400, immutable',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(file).on('error', () => {
      if (!res.headersSent) res.status(404).json({ error: 'Font file is missing' });
      else res.destroy();
    }).pipe(res);
  });

  app.delete(['/api/appearance/fonts/:id', '/api/v1/appearance/fonts/:id'], auth, (req, res) => {
    const userId = userIdOf(req);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).json({ error: 'Authentication required' });
    if (!FONT_ID.test(String(req.params.id))) return res.status(404).json({ error: 'Font not found' });
    const row = fontById.get(userId, req.params.id);
    if (!row) return res.status(404).json({ error: 'Font not found' });
    deleteFont.run(userId, row.id);
    try { fs.unlinkSync(fontPath(userId, row.id, row.ext)); } catch { /* already gone */ }
    audit?.record(req, { action: 'appearance.font.delete', targetType: 'font', targetId: row.id });
    try { broadcast?.('appearance', userId); } catch { /* best-effort */ }
    res.json({ ok: true });
  });

  // Called when an account is deleted: the FK cascade removes the rows, so the
  // binaries must be removed here or they would be orphaned on disk.
  return { cleanupUser: userId => cleanupUserFonts(DATA, userId) };
};

module.exports.cleanupUserFonts = cleanupUserFonts;
