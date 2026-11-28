'use strict';

let locked = false;
let inFlight = 0;
let idleWaiters = [];
const migrationRoute = /^\/api\/admin\/storage\/move$/;
const restartRoute = /^\/api\/admin\/server\/restart$/;
const restoreRoute = /^\/api\/(?:v1\/)?admin\/restore$/;

function exempt(req) {
  return migrationRoute.test(req.path) || restartRoute.test(req.path) || restoreRoute.test(req.path);
}

function middleware(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (locked && !exempt(req)) {
    return res.status(503).set('Retry-After', '5').json({ error: 'Storage is being moved. Please try again shortly.' });
  }
  if (exempt(req)) return next();
  inFlight += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    inFlight = Math.max(0, inFlight - 1);
    if (!inFlight) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

async function begin() {
  if (locked) throw Object.assign(new Error('Another maintenance operation is already running'), { status: 409 });
  locked = true;
  if (!inFlight) return;
  await new Promise(resolve => idleWaiters.push(resolve));
}

function end() { locked = false; }
function isLocked() { return locked; }

module.exports = { middleware, begin, end, isLocked };
