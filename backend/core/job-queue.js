'use strict';

const crypto = require('node:crypto');

function safeKind(value) {
  const kind = String(value || '');
  if (!/^[a-z][a-z0-9_.-]{1,79}$/.test(kind)) throw Object.assign(new Error('Invalid job kind'), { status: 400 });
  return kind;
}

function createJobQueue(db, { audit = null, pollMs = 1000, leaseMs = 15 * 60 * 1000 } = {}) {
  const handlers = new Map();
  const workerId = crypto.randomBytes(16).toString('hex');
  let timer = null;
  let busy = false;

  function enqueue(kindValue, payload = {}, { runAt = Date.now(), maxAttempts = 5, uniqueKey = null } = {}) {
    const kind = safeKind(kindValue);
    let payloadJson;
    try { payloadJson = JSON.stringify(payload ?? {}); }
    catch { throw Object.assign(new Error('Job payload must be JSON serializable'), { status: 400 }); }
    if (Buffer.byteLength(payloadJson, 'utf8') > 64 * 1024) throw Object.assign(new Error('Job payload is too large'), { status: 413 });
    const attempts = Math.max(1, Math.min(20, Math.trunc(Number(maxAttempts) || 5)));
    const scheduledAt = Number(runAt);
    if (!Number.isSafeInteger(scheduledAt)) throw Object.assign(new Error('Invalid job schedule'), { status: 400 });
    const key = uniqueKey == null ? null : String(uniqueKey).slice(0, 160);
    const id = crypto.randomBytes(18).toString('base64url');
    const now = Date.now();
    const result = db.prepare(`INSERT OR IGNORE INTO background_jobs
      (job_id,kind,payload_json,state,attempts,max_attempts,run_at,unique_key,created_at,updated_at)
      VALUES(?,?,?,'queued',0,?,?,?, ?,?)`).run(id, kind, payloadJson, attempts, scheduledAt, key, now, now);
    if (result.changes) return { jobId: id, created: true };
    const existing = key && db.prepare(`SELECT job_id FROM background_jobs
      WHERE unique_key=? AND state IN ('queued','processing')`).get(key);
    return { jobId: existing?.job_id || null, created: false };
  }

  function register(kindValue, handler, { intervalMs = null, uniqueKey = null, payload = {} } = {}) {
    const kind = safeKind(kindValue);
    if (typeof handler !== 'function') throw new TypeError('Job handler must be a function');
    if (handlers.has(kind)) throw new Error(`Job handler already registered: ${kind}`);
    const interval = intervalMs == null ? null : Math.max(1000, Number(intervalMs));
    handlers.set(kind, { handler, intervalMs: interval, uniqueKey, payload });
  }

  function recoverExpiredLeases(now = Date.now()) {
    return db.prepare(`UPDATE background_jobs SET
      state=CASE WHEN attempts>=max_attempts THEN 'failed' ELSE 'queued' END,
      run_at=CASE WHEN attempts>=max_attempts THEN run_at ELSE ? END,
      lease_owner=NULL,lease_until=NULL,
      last_error_code=COALESCE(last_error_code,'WORKER_LEASE_EXPIRED'),
      updated_at=?,finished_at=CASE WHEN attempts>=max_attempts THEN ? ELSE NULL END
      WHERE state='processing' AND lease_until<=?`).run(now, now, now, now).changes;
  }

  function claim(now) {
    const tx = db.transaction(() => {
      recoverExpiredLeases(now);
      const row = db.prepare(`SELECT job_id,kind,payload_json,attempts,max_attempts
        FROM background_jobs WHERE state='queued' AND run_at<=?
        ORDER BY run_at,created_at LIMIT 1`).get(now);
      if (!row) return null;
      const result = db.prepare(`UPDATE background_jobs SET state='processing',attempts=attempts+1,
        lease_owner=?,lease_until=?,updated_at=? WHERE job_id=? AND state='queued'`)
        .run(workerId, now + leaseMs, now, row.job_id);
      if (result.changes !== 1) return null;
      return { ...row, attempts: Number(row.attempts) + 1 };
    });
    return tx.immediate();
  }

  function auditResult(action, job, result) {
    try { audit?.record(null, { action, targetType: 'job', targetId: job.job_id, result }); }
    catch (error) { console.error('[DumpBox job audit]', error.message); }
  }

  async function runDueJobsOnce(now = Date.now()) {
    if (busy) return false;
    busy = true;
    let job;
    try {
      job = claim(now);
      if (!job) return false;
      auditResult('job.run.start', job, 'success');
      const entry = handlers.get(job.kind);
      if (!entry) throw Object.assign(new Error('No handler registered'), { code: 'HANDLER_UNAVAILABLE' });
      const payload = JSON.parse(job.payload_json);
      await entry.handler(payload, { jobId: job.job_id, attempt: job.attempts });
      const completedAt = Date.now();
      db.prepare(`UPDATE background_jobs SET state='succeeded',lease_owner=NULL,lease_until=NULL,
        updated_at=?,finished_at=?,last_error_code=NULL WHERE job_id=? AND state='processing' AND lease_owner=?`)
        .run(completedAt, completedAt, job.job_id, workerId);
      auditResult('job.run.success', job, 'success');
      if (entry.intervalMs) enqueue(job.kind, entry.payload, {
        runAt: completedAt + entry.intervalMs,
        uniqueKey: entry.uniqueKey
      });
      return true;
    } catch (error) {
      if (job) {
        const failedAt = Date.now();
        const terminal = job.attempts >= job.max_attempts;
        const backoff = Math.min(5 * 60 * 1000, 1000 * (2 ** Math.min(job.attempts, 8)));
        const code = /^[A-Z0-9_]{1,80}$/.test(String(error.code || '')) ? error.code : 'JOB_FAILED';
        db.prepare(`UPDATE background_jobs SET state=?,run_at=?,lease_owner=NULL,lease_until=NULL,
          updated_at=?,finished_at=?,last_error_code=? WHERE job_id=? AND state='processing' AND lease_owner=?`)
          .run(terminal ? 'failed' : 'queued', failedAt + (terminal ? 0 : backoff), failedAt,
            terminal ? failedAt : null, code, job.job_id, workerId);
        auditResult('job.run.failure', job, 'failure');
        console.error('[DumpBox job]', job.kind, code);
      }
      return !!job;
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    const now = Date.now();
    for (const [kind, entry] of handlers) {
      if (entry.intervalMs) enqueue(kind, entry.payload, { runAt: now, uniqueKey: entry.uniqueKey });
    }
    recoverExpiredLeases(now);
    timer = setInterval(() => { runDueJobsOnce().catch(error => console.error('[DumpBox job worker]', error.message)); }, pollMs);
    timer.unref?.();
    runDueJobsOnce().catch(error => console.error('[DumpBox job worker]', error.message));
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function list({ limit = 50, state = null, beforeCreatedAt = null } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const conditions = [];
    const args = [];
    if (state != null) {
      if (!['queued', 'processing', 'succeeded', 'failed', 'cancelled'].includes(state)) {
        throw Object.assign(new Error('Invalid job state'), { status: 400 });
      }
      conditions.push('state=?'); args.push(state);
    }
    if (beforeCreatedAt != null) {
      const cursor = Number(beforeCreatedAt);
      if (!Number.isSafeInteger(cursor)) throw Object.assign(new Error('Invalid job cursor'), { status: 400 });
      conditions.push('created_at<?'); args.push(cursor);
    }
    args.push(safeLimit);
    return db.prepare(`SELECT job_id AS jobId,kind,state,attempts,max_attempts AS maxAttempts,
      run_at AS runAt,created_at AS createdAt,updated_at AS updatedAt,finished_at AS finishedAt,
      last_error_code AS lastErrorCode
      FROM background_jobs ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY created_at DESC,job_id DESC LIMIT ?`).all(...args);
  }

  function cancel(jobId) {
    const result = db.prepare(`UPDATE background_jobs SET state='cancelled',updated_at=?,finished_at=?
      WHERE job_id=? AND state='queued'`).run(Date.now(), Date.now(), String(jobId));
    return result.changes === 1;
  }

  return { register, enqueue, start, stop, runDueJobsOnce, list, cancel, recoverExpiredLeases };
}

module.exports = { createJobQueue };
