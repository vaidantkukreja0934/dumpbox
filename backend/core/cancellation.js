'use strict';

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw Object.assign(new Error('Background operation was cancelled'), {
    name: 'AbortError',
    code: 'JOB_CANCELLED'
  });
}

module.exports = { throwIfAborted };
