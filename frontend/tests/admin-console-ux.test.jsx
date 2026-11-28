import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApp, CreateAccountDialog, AuditPanel, JobsPanel, MaintenancePage } from '../src/admin.jsx';

const jsonResponse = (body, status = 200) => Promise.resolve({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const okGuard = action => action();

const resourceResponse = body => jsonResponse(body);

const emptyUsers = { users: [] };
const overview = { users: 0, files: 0, trash: 0, shares: 0, storage: {}, health: {}, services: [], facts: [], administrators: [] };
const system = { disk: null };
const storage = { active: { n: 0 }, trash: { n: 0 } };
const settings = { features: { webdavEnabled: false, dropRoomsEnabled: false, localDropEnabled: false, smbEnabled: false, uploadMaxGb: 20, trashRetentionDays: 30 }, totals: { activeWebdavCredentials: 0, activeRooms: 0 }, storageMove: null };
const runtime = { activeState: 'inactive', supported: false, unit: '', scope: '', reason: 'unsupported host' };

describe('CreateAccountDialog', () => {
  it('requires a temporary password of at least 8 characters', () => {
    render(<CreateAccountDialog onClose={vi.fn()} onCreated={vi.fn()} />);
    expect(screen.getByText('8 or more characters. Ask the person to change it after signing in.')).toBeTruthy();
    const name = screen.getByLabelText(/Username/);
    const password = screen.getByLabelText(/Temporary password/);
    const submit = screen.getByRole('button', { name: 'Create account' });
    fireEvent.change(name, { target: { value: 'alice' } });
    fireEvent.change(password, { target: { value: '123456' } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(password, { target: { value: '12345678' } });
    expect(submit.disabled).toBe(false);
  });
});

describe('AuditPanel', () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows friendly action labels and keeps the full action code available', async () => {
    fetchMock.mockResolvedValue(resourceResponse({ items: [
      { id: 'a1', createdAt: '2026-11-14T00:00:00.000Z', action: 'admin.user.password_reset', result: 'success', actorId: 1, actorLabel: null, targetType: 'user', targetId: '2', requestIp: '127.0.0.1' },
      { id: 'a2', createdAt: '2026-11-14T00:00:01.000Z', action: 'auth.failure', result: 'denied', actorId: null, actorLabel: 'system', targetType: null, targetId: null, requestIp: null },
    ] }));
    render(<AuditPanel userList={[{ id: 1, username: 'root' }]} />);
    const reset = await screen.findByText('Reset password');
    expect(reset).toBeTruthy();
    expect(reset.closest('code').getAttribute('title')).toBe('admin.user.password_reset');
    expect(screen.getByText('Failed sign-in attempt')).toBeTruthy();
    expect(screen.getByText('System')).toBeTruthy();
    expect(screen.getByText('root')).toBeTruthy();
  });

  it('shows empty state, then error state, and retry recovers', async () => {
    fetchMock.mockResolvedValueOnce(resourceResponse({ items: [] }));
    const { unmount } = render(<AuditPanel userList={[]} />);
    expect(await screen.findByText('No audit events yet')).toBeTruthy();
    unmount();

    fetchMock.mockRejectedValueOnce(new Error('Network refused'));
    render(<AuditPanel userList={[]} />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    fetchMock.mockResolvedValueOnce(resourceResponse({ items: [
      { id: 'b1', createdAt: '2026-11-14T00:00:00.000Z', action: 'account.username_change', result: 'success', actorId: 2, targetType: 'user', targetId: '3', requestIp: '127.0.0.1' },
    ] }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Renamed account')).toBeTruthy();
  });
});

describe('JobsPanel', () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows empty state when no jobs exist', async () => {
    fetchMock.mockResolvedValue(resourceResponse({ jobs: [] }));
    render(<JobsPanel guard={okGuard} setDialog={vi.fn()} />);
    expect(await screen.findByText('No background jobs')).toBeTruthy();
  });

  it('shows error state with retry that recovers', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Server unavailable'));
    render(<JobsPanel guard={okGuard} setDialog={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    fetchMock.mockResolvedValueOnce(resourceResponse({ jobs: [
      { id: 'j1', type: 'maintenance.cleanup', status: 'succeeded', attempts: 1, max_attempts: 3, created_at: '2026-11-14T00:00:00.000Z', updated_at: '2026-11-14T00:00:05.000Z', last_error: null, cancel_requested_at: null },
    ] }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Cleanup')).toBeTruthy();
  });

  it('opens a confirmation dialog before cancelling a job', async () => {
    const setDialog = vi.fn();
    fetchMock.mockResolvedValue(resourceResponse({ jobs: [
      { id: 'j2', type: 'backup', status: 'running', attempts: 1, max_attempts: 3, created_at: '2026-11-14T00:00:00.000Z', updated_at: '2026-11-14T00:00:05.000Z', last_error: null, cancel_requested_at: null },
    ] }));
    render(<JobsPanel guard={okGuard} setDialog={setDialog} />);
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    fireEvent.click(cancel);
    expect(setDialog).toHaveBeenCalledWith(expect.objectContaining({ confirm: expect.objectContaining({ onConfirm: expect.any(Function) }) }));
  });
});

describe('MaintenancePage', () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn(input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/admin/runtime/logs')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ supported: false, lines: [], reason: 'unsupported host' }) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows service as unavailable when the host backend reports unsupported', async () => {
    render(<MaintenancePage runtime={{ data: runtime }} s={{ features: {} }} system={{ data: system }} working={false} guard={okGuard} setDialog={vi.fn()} push={vi.fn()} reloadCore={vi.fn()} />);
    expect(screen.getByText('Service status unavailable')).toBeTruthy();
    expect(await screen.findByText('Logs unavailable')).toBeTruthy();
  });
});

describe('AdminApp deep linking', () => {
  let fetchMock;
  const route = (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/admin/overview') || url === '/admin/overview') return resourceResponse(overview);
    if (url.includes('/admin/users') || url === '/admin/users') return resourceResponse(emptyUsers);
    if (url.includes('/admin/settings') || url === '/admin/settings') return resourceResponse(settings);
    if (url === '/system' || url.includes('/system')) return resourceResponse(system);
    if (url === '/storage' || url.includes('/storage')) return resourceResponse(storage);
    if (url === '/admin/runtime' || url.includes('/admin/runtime')) return resourceResponse(runtime);
    if (url === '/session' || url.includes('/session')) return resourceResponse({ user: null });
    if (url.includes('/admin/audit')) return resourceResponse({ items: [] });
    if (url.includes('/admin/jobs')) return resourceResponse({ jobs: [] });
    if (url.includes('/admin/runtime/logs')) return resourceResponse({ supported: false, lines: [], reason: 'unsupported host' });
    return resourceResponse({});
  };

  beforeEach(() => {
    fetchMock = vi.fn(route);
    vi.stubGlobal('fetch', fetchMock);
    window.location.hash = '';
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  it('initializes from a valid #admin- hash', async () => {
    window.location.hash = '#admin-accounts';
    render(<AdminApp />);
    expect(await screen.findByText('No accounts yet')).toBeTruthy();
  });

  it('falls back to Overview for an unknown section hash', async () => {
    window.location.hash = '#admin-bogus';
    render(<AdminApp />);
    expect((await screen.findAllByText('Overview')).length).toBeGreaterThan(0);
  });

  it('updates the hash when navigating sections', async () => {
    render(<AdminApp />);
    fireEvent.click(await screen.findByRole('button', { name: /Accounts/ }));
    await waitFor(() => expect(window.location.hash).toBe('#admin-accounts'));
    fireEvent.click(screen.getByRole('button', { name: /Maintenance/ }));
    await waitFor(() => expect(window.location.hash).toBe('#admin-maintenance'));
  });
});
