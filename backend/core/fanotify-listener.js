'use strict';

/**
 * DumpBox fanotify listener lifecycle manager.
 *
 * The actual kernel event source is the small C helper (tools/fanotify-helper.c)
 * which is compiled on the host as part of the host-gated integration. This
 * module owns the lifecycle: spawn, monitor, restart (bounded), health, and
 * reconciliation integration. It NEVER claims to be monitoring unless the
 * child helper is actually running and producing events.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const RESTART_MAX = 3;
const RESTART_WINDOW_MS = 60 * 1000;
const DEDUPE_WINDOW_MS = 2000;

function resolveHelper() {
  const fromEnv = process.env.DUMPBOX_FANOTIFY_HELPER;
  if (fromEnv) return fromEnv;
  const candidates = [
    path.join(process.cwd(), 'tools', 'fanotify-helper'),
    path.join(__dirname, '..', '..', 'tools', 'fanotify-helper'),
  ];
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch {}
  }
  return null;
}

class FanotifyListener {
  /**
   * @param {object} opts
   * @param {string} opts.activeRoot absolute managed storage root to mark
   * @param {Function} [opts.onRequestRescan] () => void (full scan request)
   * @param {Function} [opts.onEvent] (ev) => void (single normalized event)
   * @param {Function} [opts.helperResolver] () => string|null
   * @param {Function} [opts.spawnFn] helper override for tests
   */
  constructor(opts) {
    this.activeRoot = opts.activeRoot;
    this.onRequestRescan = opts.onRequestRescan || (() => {});
    this.onEvent = opts.onEvent || (() => {});
    this.helperResolver = opts.helperResolver || resolveHelper;
    this.spawnFn = opts.spawnFn || spawn;
    this.child = null;
    this.running = false;
    this.degraded = null; // reason string when stopped after failures
    this.startedAt = null;
    this.events = 0;
    this.overflows = 0;
    this.restartCount = 0;
    this.lastRestartAt = [];
    this._seen = new Map(); // ino -> ts
    this._buf = '';
    this._closed = false;
  }

  get health() {
    return {
      running: this.running && !!this.child,
      mode: this.running ? 'kernel' : 'disabled',
      degraded: this.degraded,
      events: this.events,
      overflows: this.overflows,
      restarts: this.restartCount,
      startedAt: this.startedAt,
      helper: this.helperResolver(),
    };
  }

  _dedupe(ev) {
    // The helper currently does not decode opaque file handles; fall back to
    // pid+name when dev/ino are unknown so distinct events are not collapsed.
    const key = (ev.dev && ev.ino) ? `${ev.dev}:${ev.ino}` : `${ev.pid}:${ev.name}`;
    const now = Date.now();
    const last = this._seen.get(key);
    if (last && now - last < DEDUPE_WINDOW_MS) return true;
    this._seen.set(key, now);
    if (this._seen.size > 10000) {
      for (const [k, v] of this._seen) {
        if (now - v >= DEDUPE_WINDOW_MS) this._seen.delete(k);
      }
    }
    return false;
  }

  _handleLine(line) {
    line = line.trim();
    if (!line) return;
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj.kind === 'overflow') {
      this.overflows += 1;
      this.onRequestRescan();
      return;
    }
    if (obj.kind === 'event') {
      this.events += 1;
      const ev = { mask: Array.isArray(obj.mask) ? obj.mask : [], dev: Number(obj.dev) || 0, ino: Number(obj.ino) || 0, pid: Number(obj.pid) || 0, name: String(obj.name || '') };
      if (!this._dedupe(ev)) this.onEvent(ev);
    }
  }

  _onChildData(chunk) {
    this._buf += String(chunk);
    let idx;
    while ((idx = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, idx);
      this._buf = this._buf.slice(idx + 1);
      this._handleLine(line);
    }
  }

  _onChildExit(code) {
    if (this._closed) return;
    const wasRunning = this.running;
    this.running = false;
    this.child = null;
    if (!wasRunning) return;
    const now = Date.now();
    this.lastRestartAt.push(now);
    while (this.lastRestartAt.length && now - this.lastRestartAt[0] > RESTART_WINDOW_MS) this.lastRestartAt.shift();
    if (this.lastRestartAt.length > RESTART_MAX) {
      this.degraded = `helper exited ${code} times within ${RESTART_WINDOW_MS}ms; listener stopped`;
      return;
    }
    this.restartCount += 1;
    const self = this;
    setTimeout(() => { if (!self._closed) self.start(); }, 500);
  }

  start() {
    if (this.running) return { ok: false, reason: 'already running' };
    const helper = this.helperResolver();
    if (!helper) {
      this.degraded = 'fanotify helper binary not found (host-gated build required)';
      return { ok: false, reason: this.degraded };
    }
    this._closed = false;
    this.degraded = null;
    let child;
    try {
      child = this.spawnFn(helper, [this.activeRoot], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.degraded = `failed to spawn helper: ${err.message}`;
      return { ok: false, reason: this.degraded };
    }
    this.child = child;
    this.running = true;
    if (!this.startedAt) this.startedAt = new Date().toISOString();
    child.stdout.on('data', chunk => this._onChildData(chunk));
    child.stderr.on('data', () => {});
    child.on('exit', code => this._onChildExit(code));
    child.on('error', err => {
      this.degraded = `helper error: ${err.message}`;
      this.running = false;
      this.child = null;
    });
    return { ok: true };
  }

  stop() {
    this._closed = true;
    const child = this.child;
    this.child = null;
    this.running = false;
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
    }
    return { ok: true };
  }

  restart() {
    this.stop();
    this._closed = false;
    return this.start();
  }
}

module.exports = { FanotifyListener, RESTART_MAX, RESTART_WINDOW_MS, resolveHelper };
