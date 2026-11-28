'use strict';

/**
 * Build an idempotent shutdown function for the single-process server.
 * A timed-out job must not race a closed SQLite handle, so the database is
 * closed only after the active worker promise settles.
 */
function createGracefulShutdown({
  server,
  queue,
  realtime,
  stopWorker = () => {},
  closeResources = () => {},
  getActiveJobRun = () => null,
  closeDatabase = () => {},
  log = () => {},
  timeoutMs = 30_000
}) {
  if (!server || typeof server.close !== 'function') throw new TypeError('HTTP server is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5 * 60_000) {
    throw new RangeError('Shutdown timeout is invalid');
  }

  let shutdownPromise = null;
  return function shutdown(signal = 'shutdown') {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      stopWorker();
      queue?.stop?.();
      realtime?.closeAll?.();
      closeResources();

      const httpClosed = new Promise(resolve => {
        if (!server.listening) return resolve(true);
        server.close(() => resolve(true));
      });
      server.closeIdleConnections?.();

      let deadlineTimer;
      const deadline = new Promise(resolve => {
        deadlineTimer = setTimeout(() => resolve(false), timeoutMs);
        deadlineTimer.unref?.();
      });
      const httpDrained = await Promise.race([httpClosed, deadline]);
      if (!httpDrained) {
        log(`[DumpBox] ${signal}: HTTP drain timed out; closing remaining connections`);
        server.closeAllConnections?.();
      }

      const activeJobRun = getActiveJobRun();
      const jobSettled = !activeJobRun || await Promise.race([
        Promise.resolve(activeJobRun).then(() => true, () => true),
        deadline
      ]);
      clearTimeout(deadlineTimer);

      if (!jobSettled) {
        log(`[DumpBox] ${signal}: background job did not stop before the shutdown deadline; SQLite remains open for process teardown`);
        return { httpDrained, jobSettled: false, databaseClosed: false };
      }

      await httpClosed;
      try {
        closeDatabase();
        return { httpDrained, jobSettled: true, databaseClosed: true };
      } catch (error) {
        log(`[DumpBox] Database close failed: ${String(error?.message || error).slice(0, 300)}`);
        return { httpDrained, jobSettled: true, databaseClosed: false };
      }
    })();
    return shutdownPromise;
  };
}

module.exports = { createGracefulShutdown };
