import { describe, it, expect } from 'vitest';
import { describeService } from '../src/admin.jsx';

describe('describeService', () => {
  it('shows checking while the runtime payload is missing', () => {
    const s = describeService(null);
    expect(s.loading).toBe(true);
    expect(s.label).toBe('Checking…');
  });

  it('names host-managed mode honestly', () => {
    const s = describeService({ supported: false, mode: 'external', reason: 'Service control is handled outside this installation.' });
    expect(s.label).toBe('Managed by the host environment');
    expect(s.tone).toBe('off');
  });

  it('reports unavailable when the service manager cannot be queried', () => {
    const s = describeService({ supported: false, reason: 'systemd is not installed.' });
    expect(s.label).toBe('Service status unavailable');
    expect(s.hint).toContain('systemd');
  });

  it('marks a running managed service active and controllable', () => {
    const s = describeService({ supported: true, mode: 'managed-running', activeState: 'active', subState: 'running' });
    expect(s.tone).toBe('ok');
    expect(s.label).toContain('systemd · active (running)');
    expect(s.canStop).toBe(true);
    expect(s.hint).toContain('running under systemd');
  });

  it('never offers controls for a healthy-but-unmanaged backend', () => {
    const s = describeService({ supported: true, mode: 'managed-stopped' });
    expect(s.label).toBe('Service not active');
    expect(s.category).toBe('service-unavailable');
    expect(s.canStop).toBe(false);
    expect(s.canStart).toBe(false);
    expect(s.hint).toContain('second instance');
  });

  it('classifies a healthy backend running outside systemd as warn, not red', () => {
    const s = describeService({ supported: true, mode: 'external', healthy: true });
    expect(s.category).toBe('external-healthy');
    expect(s.tone).toBe('warn');
    expect(s.label).toBe('Backend healthy · running outside systemd');
    expect(s.canStart).toBe(false);
    expect(s.canStop).toBe(false);
  });

  it('marks an unhealthy backend bad, with no start offered', () => {
    const s = describeService({ supported: true, mode: 'external', healthy: false, reason: 'not responding' });
    expect(s.category).toBe('unhealthy');
    expect(s.tone).toBe('bad');
    expect(s.canStart).toBe(false);
    expect(s.canStop).toBe(false);
  });

  it('distinguishes an uninstalled service from a failed one', () => {
    const s = describeService({ supported: true, mode: 'uninstalled', reason: 'Unit not found.' });
    expect(s.label).toBe('Service not installed');
    expect(s.tone).toBe('off');
  });

  it('falls back to unknown when the mode is unexpected', () => {
    const s = describeService({ supported: true, mode: 'weird' });
    expect(s.label).toBe('Service state unknown');
    expect(s.tone).toBe('warn');
  });
});
