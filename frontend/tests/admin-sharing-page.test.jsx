import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApp, normalizeEnablePlan } from '../src/admin.jsx';

const ok = body => Promise.resolve({ ok: true, status: 200, json: async () => body });
const settings = {
  features: { webdavEnabled: false, dropRoomsEnabled: false, localDropEnabled: false, uploadMaxGb: 20, runningUploadMaxGb: 20, trashRetentionDays: 30 },
  totals: { activeWebdavCredentials: 0, activeRooms: 0 }, health: { database: 'ready', storage: 'ready', freePercent: 60 },
  storage: { currentPath: '/data/storage' }, smb: { enabled: false, shareName: 'dumpbox', addressHints: ['nas.local'], users: { configured: [] }, onboardingCompleted: true }, storageMove: null,
};
const routes = {
  '/admin/overview': { users: 1, enabled: 1, admins: 1, activeFiles: { count: 0, bytes: 0 }, trash: { count: 0, bytes: 0 }, activeShares: 0 },
  '/system': { disk: { total: 1000, free: 600 } }, '/storage': { active: { n: 0, c: 0 }, trash: { n: 0, c: 0 } },
  '/admin/users': { users: [] }, '/admin/settings': settings, '/admin/runtime': { supported: false, reason: 'unsupported host' }, '/session': { user: null },
};
const route = input => { const url = typeof input === 'string' ? input : input.url; const key = Object.keys(routes).find(k => url.endsWith('/api' + k)); return ok(key ? routes[key] : {}); };

describe('Server Admin structure', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn(route)); window.location.hash = ''; });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = ''; });

  it('groups navigation and gives SMB its own Network sharing section', async () => {
    window.location.hash = '#admin-sharing';
    render(<AdminApp />);
    expect(await screen.findByRole('heading', { name: 'Network sharing' })).toBeTruthy();
    for (const caption of ['Server', 'Data', 'System']) expect(screen.getByText(caption, { selector: '.sa-nav-caption' })).toBeTruthy();
    expect(await screen.findByText('SMB File Sharing', { selector: 'h3' })).toBeTruthy();
  });

  it('keeps Storage short with tabs and no longer embeds the SMB manager', async () => {
    window.location.hash = '#admin-storage';
    render(<AdminApp />);
    expect(await screen.findByRole('tab', { name: 'Capacity' })).toBeTruthy();
    expect(screen.queryByText('SMB File Sharing', { selector: 'h3' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Location & backup' }));
    expect(await screen.findByText('Backup and restore')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Limits & Trash' }));
    expect(await screen.findByText('Maximum size per file (GB)', { exact: false })).toBeTruthy();
  });

  it('navigates to Network sharing and updates the hash', async () => {
    render(<AdminApp />);
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Server Admin sections' })).getByRole('button', { name: /^Network sharing/ }));
    await waitFor(() => expect(window.location.hash).toBe('#admin-sharing'));
  });
});

describe('normalizeEnablePlan', () => {
  it('fills in the parts the SMB card reads so a partial server reply cannot crash it', () => {
    const plan = normalizeEnablePlan({});
    expect(plan.bind.ok).toBe(true);
    expect(plan.plan.steps).toEqual([]);
    expect(plan.detect.elevation.methods).toEqual([]);
    expect(plan.detect.smbSoftware).toEqual({});
    expect(normalizeEnablePlan(null)).toBeNull();
  });
  it('leaves a complete reply untouched', () => {
    const full = { bind: { ok: false, error: 'x' }, plan: { steps: [{ id: 'a' }] }, detect: { elevation: { methods: ['pkexec'] }, passdb: { available: ['alice'] } } };
    const out = normalizeEnablePlan(full);
    expect(out.bind).toEqual({ ok: false, error: 'x' });
    expect(out.plan.steps).toEqual([{ id: 'a' }]);
    expect(out.detect.passdb.available).toEqual(['alice']);
  });
});
