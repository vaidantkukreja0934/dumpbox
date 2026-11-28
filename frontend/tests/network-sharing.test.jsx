import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApp } from '../src/admin.jsx';
import { Settings } from '../src/panels.jsx';

const settings = webdavEnabled => ({
  features: { webdavEnabled, dropRoomsEnabled: false, localDropEnabled: false, uploadMaxGb: 20, runningUploadMaxGb: 20, trashRetentionDays: 30 },
  totals: { activeWebdavCredentials: 0, activeRooms: 0 },
  health: { database: 'ready', storage: 'ready', freePercent: 60 },
  storage: { currentPath: '/data/storage' },
  smb: { enabled: false, shareName: 'dumpbox', addressHints: ['nas.local'], users: { configured: [] }, onboardingCompleted: true },
  storageMove: null,
});

const json = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });

describe('unified Network sharing', () => {
  let state;
  const fetchMock = vi.fn((input, options = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = options.method || 'GET';
    if (url.endsWith('/api/admin/settings')) return json({ ...settings(state.webdav), totals: { ...settings(state.webdav).totals, activeWebdavCredentials: state.creds.filter(c => !c.revoked_at).length } });
    if (url.endsWith('/api/webdav/credentials') && method === 'GET') {
      if (state.listError) return json({ error: 'Credentials are unavailable' }, 503);
      return json({ credentials: state.creds });
    }
    if (url.endsWith('/api/webdav/credentials') && method === 'POST') {
      const { label } = JSON.parse(options.body);
      const row = { id: state.nextId++, label, created_at: '2026-11-22T10:00:00.000Z', revoked_at: null };
      state.creds = [row, ...state.creds];
      state.posts += 1;
      if (state.postGate) return state.postGate.then(() => json({ token: 'tok-secret-123', username: 'tester', label, warning: 'Copy this token now.' }, 201));
      return json({ token: 'tok-secret-123', username: 'tester', label, warning: 'Copy this token now.' }, 201);
    }
    if (/\/api\/webdav\/credentials\/\d+$/.test(url) && method === 'DELETE') {
      const id = Number(url.split('/').pop());
      state.creds = state.creds.map(c => c.id === id ? { ...c, revoked_at: '2026-11-22T11:00:00.000Z' } : c);
      return json({ ok: true });
    }
    if (url.endsWith('/api/admin/overview')) return json({ users: 1, enabled: 1, admins: 1, activeFiles: { count: 0, bytes: 0 }, trash: { count: 0, bytes: 0 }, activeShares: 0 });
    if (url.endsWith('/api/system')) return json({ disk: { total: 1000, free: 600 }, uptime: 3600 });
    if (url.endsWith('/api/storage')) return json({ active: { n: 0, c: 0 }, trash: { n: 0, c: 0 } });
    if (url.endsWith('/api/admin/users')) return json({ users: [] });
    if (url.endsWith('/api/admin/runtime')) return json({ supported: false, reason: 'unsupported host' });
    if (url.endsWith('/api/upload-links')) return json({ links: [] });
    return json({});
  });

  beforeEach(() => {
    state = { webdav: true, creds: [], nextId: 1, posts: 0, listError: false, postGate: null };
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '#admin-sharing';
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.location.hash = ''; fetchMock.mockClear(); });

  it('shows SMB and WebDAV together on Network sharing', async () => {
    render(<AdminApp />);
    expect(await screen.findByRole('heading', { name: 'Network sharing' })).toBeTruthy();
    expect(await screen.findByText('SMB File Sharing', { selector: 'h3' })).toBeTruthy();
    expect(await screen.findByText('WebDAV', { selector: 'h3' })).toBeTruthy();
    expect(await screen.findByText('Device passwords', { selector: 'h3' })).toBeTruthy();
    expect(screen.getByText('Connect a device', { selector: 'h3' })).toBeTruthy();
  });

  it('creates a device password, shows it once and revokes it', async () => {
    render(<AdminApp />);
    const name = await screen.findByPlaceholderText('e.g. Mint laptop, iPad');
    fireEvent.change(name, { target: { value: 'Mint laptop' } });
    fireEvent.click(screen.getByRole('button', { name: /Create password/ }));
    expect(await screen.findByTestId('webdav-password')).toBeTruthy();
    expect(screen.getByText('tok-secret-123')).toBeTruthy();
    expect(screen.getByText(/cannot be shown again/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(screen.getByText('Revoke this password?').closest('.sa-cred-confirm')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.getByText(/Revoked passwords \(1\)/)).toBeTruthy());
  });

  it('shows an empty state and copies the one-time password', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<AdminApp />);
    expect(await screen.findByText('No device passwords yet')).toBeTruthy();
    const name = await screen.findByPlaceholderText('e.g. Mint laptop, iPad');
    fireEvent.change(name, { target: { value: 'Phone' } });
    fireEvent.click(screen.getByRole('button', { name: /Create password/ }));
    await screen.findByTestId('webdav-password');
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('tok-secret-123'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
  });

  it('recovers from a credential list error', async () => {
    state.listError = true;
    render(<AdminApp />);
    expect(await screen.findByText('Credentials are unavailable')).toBeTruthy();
    state.listError = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No device passwords yet')).toBeTruthy();
  });

  it('ignores duplicate create submissions', async () => {
    let release;
    state.postGate = new Promise(resolve => { release = resolve; });
    render(<AdminApp />);
    const name = await screen.findByPlaceholderText('e.g. Mint laptop, iPad');
    fireEvent.change(name, { target: { value: 'Tablet' } });
    const button = screen.getByRole('button', { name: /Create password/ });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(state.posts).toBe(1));
    release();
    await screen.findByTestId('webdav-password');
    expect(state.posts).toBe(1);
  });

  it('does not duplicate WebDAV management in Services', async () => {
    window.location.hash = '#admin-services';
    render(<AdminApp />);
    expect(await screen.findByRole('heading', { name: 'Services' })).toBeTruthy();
    await screen.findByText('Drop Rooms');
    expect(screen.queryByText('WebDAV')).toBeNull();
    expect(screen.queryByText('Device passwords')).toBeNull();
  });

  it('does not duplicate WebDAV credential management in Settings → Security', async () => {
    render(<Settings prefs={{}} setPrefs={() => {}} storage={{ active: { c: 0, n: 0 }, trash: { c: 0, n: 0 } }}
      onClose={() => {}} openProfile={() => {}} logout={() => {}} profile={{ username: 'tester', role: 'USER' }} toast={() => {}}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Security' }));
    expect(await screen.findByText('Account')).toBeTruthy();
    expect(screen.queryByText('WebDAV access')).toBeNull();
    expect(screen.queryByText('Device passwords')).toBeNull();
  });
});
