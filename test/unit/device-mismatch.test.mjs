import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('assertSameDevice rejects different filesystems with an actionable error', async () => {
  const { assertSameDevice } = await import('/opt/dumpbox/backend/core/smb-view.js');
  const realStat = fs.statSync;
  try {
    // Simulate two different devices.
    fs.statSync = p => ({ dev: String(p).includes('view') ? 812 : 802 });
    assert.throws(
      () => assertSameDevice('/storage', '/data/smb-view'),
      /different filesystem.*EXDEV/s
    );
    // Same device passes.
    fs.statSync = () => ({ dev: 802 });
    assert.doesNotThrow(() => assertSameDevice('/storage', '/storage/smb-view'));
    // Missing roots produce a clear startup error, not a crash.
    fs.statSync = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    assert.throws(() => assertSameDevice('/nope', '/nope2'), /cannot stat/);
  } finally {
    fs.statSync = realStat;
  }
});
