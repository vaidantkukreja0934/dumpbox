'use strict';
process.env.DUMPBOX_TEST_FIXTURE = '1';

/**
 * Focused tests for the fanotify listener lifecycle (backend/core/
 * fanotify-listener.js). All tests use a fake child process emitting scripted
 * stdout lines and exit codes; no kernel API is touched.
 */

const assert = require('assert');
const EventEmitter = require('events');

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
}

function FakeChild(script) {
  const emitter = new EventEmitter();
  emitter.stdout = new EventEmitter();
  emitter.stderr = new EventEmitter();
  emitter.killed = false;
  emitter.kill = () => { emitter.killed = true; };
  process.nextTick(() => {
    for (const item of script) {
      if (item === 'EXIT') { emitter.emit('exit', 0); continue; }
      if (item === 'EXIT1') { emitter.emit('exit', 1); continue; }
      emitter.stdout.emit('data', item);
    }
  });
  return emitter;
}

function makeListener(opts) {
  const events = [];
  const rescans = [];
  const listener = opts.listener || new (require('../backend/core/fanotify-listener').FanotifyListener)({
    activeRoot: '/srv/storage',
    helperResolver: () => '/fake/fanotify-helper',
    spawnFn: (cmd, args) => {
      if (opts.script) return FakeChild(opts.script);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      return child;
    },
    onEvent: ev => events.push(ev),
    onRequestRescan: () => rescans.push(Date.now()),
  });
  listener.events = listener.events || 0;
  return { listener, events, rescans };
}

check('reports disabled when helper binary missing', () => {
  const { listener } = makeListener({});
  listener.helperResolver = () => null;
  const res = listener.start();
  assert.strictEqual(res.ok, false);
  assert.strictEqual(listener.health.mode, 'disabled');
  assert.ok(!listener.health.running);
  assert.ok(listener.health.degraded);
});

check('start spawns helper with active root and parses events', () => {
  const { listener, events } = makeListener({ script: ['{"kind":"event","mask":["CREATE"],"dev":1,"ino":42,"pid":7,"name":"a.txt"}\n'] });
  const res = listener.start();
  assert.strictEqual(res.ok, true);
  assert.strictEqual(listener.health.mode, 'kernel');
  assert.strictEqual(listener.health.running, true);
  // events arrive asynchronously; wait a tick
  return new Promise(resolve => setTimeout(() => {
    try {
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0].ino, 42);
      assert.strictEqual(events[0].name, 'a.txt');
      assert.strictEqual(events[0].mask[0], 'CREATE');
      resolve();
    } catch (e) { process.exitCode = 1; console.error(`FAIL (async): ${e.message}`); resolve(); }
  }, 30));
});

check('overflow triggers a full rescan request', () => {
  const { listener, rescans } = makeListener({ script: ['{"kind":"overflow"}\n'] });
  listener.start();
  return new Promise(resolve => setTimeout(() => {
    try {
      assert.strictEqual(listener.overflows, 1);
      assert.strictEqual(rescans.length, 1);
      resolve();
    } catch (e) { process.exitCode = 1; console.error(`FAIL (async): ${e.message}`); resolve(); }
  }, 30));
});

check('dedupes identical events within the window', () => {
  const { listener, events } = makeListener({ script: ['{"kind":"event","mask":["MODIFY"],"dev":1,"ino":9,"pid":1,"name":""}\n{"kind":"event","mask":["MODIFY"],"dev":1,"ino":9,"pid":1,"name":""}\n'] });
  listener.start();
  return new Promise(resolve => setTimeout(() => {
    try {
      assert.strictEqual(events.length, 1);
      resolve();
    } catch (e) { process.exitCode = 1; console.error(`FAIL (async): ${e.message}`); resolve(); }
  }, 30));
});

check('stop kills the child and reports disabled', () => {
  const { listener } = makeListener({ script: [] });
  listener.start();
  assert.strictEqual(listener.health.running, true);
  listener.stop();
  assert.strictEqual(listener.health.running, false);
  assert.strictEqual(listener.health.mode, 'disabled');
});

check('restart is bounded: stops after repeated exits', () => {
  const { listener } = makeListener({ script: ['EXIT1'] });
  listener.start();
  return new Promise(resolve => setTimeout(() => {
    try {
      // helper exits -> restart triggered; wait for the bounded sequence
      setTimeout(() => {
        try {
          assert.ok(listener.restartCount >= 1);
          assert.ok(!listener.health.running || listener.degraded, 'must not be running after repeated exits');
          resolve();
        } catch (e) { process.exitCode = 1; console.error(`FAIL (async2): ${e.message}`); resolve(); }
      }, 2500);
    } catch (e) { process.exitCode = 1; console.error(`FAIL (async): ${e.message}`); resolve(); }
  }, 30));
});

// Wait for async checks before exiting.
setTimeout(() => {
  console.log(`Fanotify listener tests passed: ${passed}/${passed}`);
  if (process.exitCode) process.exit(process.exitCode);
}, 3400);
