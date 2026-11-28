'use strict';

module.exports = function realtimeDomain({ app, auth, db }) {
  const sseClients = new Set();
  const insertEvent = db.prepare('INSERT INTO change_events(user_id,event_type,created_at) VALUES(?,?,?)');
  const eventRetentionLimit = 4096;

  function formatEvent(event) {
    return `id: ${event.id}\nevent: change\ndata: ${JSON.stringify({ kind: event.event_type, t: Date.parse(event.created_at) || Date.now() })}\n\n`;
  }

  function broadcast(kind, uid) {
    const eventType = String(kind || 'change').slice(0, 40);
    const userId = uid === undefined || uid === null ? null : Number(uid);
    if (userId !== null && !Number.isSafeInteger(userId)) throw new TypeError('Invalid event user ID');
    let event;
    try {
      event = db.transaction(() => {
        const createdAt = new Date().toISOString();
        const inserted = insertEvent.run(userId, eventType, createdAt);
        const id = Number(inserted.lastInsertRowid);
        if (id % 64 === 0) {
          db.prepare(`DELETE FROM change_events WHERE id < (
            SELECT id FROM change_events ORDER BY id DESC LIMIT 1 OFFSET ?
          )`).run(eventRetentionLimit - 1);
          db.prepare("DELETE FROM change_events WHERE created_at < datetime('now','-30 days')").run();
        }
        return { id, user_id: userId, event_type: eventType, created_at: createdAt };
      }).immediate();
    } catch (error) {
      // Change events only invalidate client caches; resource reads remain the
      // source of truth. A failed journal insert must not turn a committed
      // file mutation into an apparent API failure.
      console.error('[DumpBox events] Could not persist change notification:', error.message);
      return;
    }

    const message = formatEvent(event);
    for (const client of sseClients) {
      if (event.user_id !== null && client.userId !== event.user_id) continue;
      try { client.res.write(message); }
      catch { client.close(); }
    }
  }

  function openStream(req, res) {
    const userId = Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(401).end();
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-cache, no-store, no-transform',
      ...(req.path === '/api/v1/events' ? { 'X-DumpBox-API-Version': '1' } : {}),
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    if (res.flushHeaders) res.flushHeaders();
    res.write('retry: 3000\n\n');

    const rawCursor = String(req.get('Last-Event-ID') || '');
    if (/^\d{1,16}$/.test(rawCursor)) {
      const cursor = Number(rawCursor);
      if (Number.isSafeInteger(cursor)) {
        const oldest = db.prepare('SELECT MIN(id) AS id FROM change_events').get().id;
        const newest = db.prepare('SELECT MAX(id) AS id FROM change_events').get().id;
        const cursorExpired = (oldest !== null && cursor < Number(oldest) - 1) ||
          (newest === null ? cursor > 0 : cursor > Number(newest));
        const rows = cursorExpired ? [] : db.prepare(`SELECT id,user_id,event_type,created_at
          FROM change_events WHERE id>? AND (user_id IS NULL OR user_id=?)
          ORDER BY id LIMIT 1001`).all(cursor, userId);
        if (cursorExpired || rows.length > 1000) {
          res.write(`id: ${newest ?? 0}\nevent: reset\ndata: {"reason":"cursor_expired"}\n\n`);
        } else {
          for (const event of rows) res.write(formatEvent(event));
        }
      }
    }

    const client = { res, userId, heartbeat: null, close: null };
    client.close = () => {
      if (!sseClients.delete(client)) return;
      if (client.heartbeat) clearInterval(client.heartbeat);
      client.heartbeat = null;
    };
    sseClients.add(client);
    client.heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); }
      catch { client.close(); }
    }, 25000);
    client.heartbeat.unref?.();
    res.once('close', client.close);
    res.once('finish', client.close);
  }

  app.get('/api/events', auth, openStream);
  app.get('/api/v1/events', auth, openStream);
  function closeAll() {
    let closed = 0;
    for (const client of [...sseClients]) {
      client.close();
      try {
        client.res.write('event: shutdown\ndata: {"reason":"server_shutdown"}\n\n');
        client.res.end();
        closed += 1;
      } catch {
        try { client.res.destroy(); } catch {}
      }
    }
    return closed;
  }
  return { broadcast, closeAll };
};
