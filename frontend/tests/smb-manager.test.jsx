import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { SmbCard, SmbFolderTree, OnboardingBanner } from '../src/admin.jsx';

afterEach(cleanup);

const tree = {
  path: '', parent: null,
  owner: { username: 'admin', shareName: 'dumpbox-admin' },
  root: { path: '', label: 'Entire storage (own account)', shared: true, shareName: 'dumpbox-admin' },
  users: ['alice'],
  entries: [
    { name: 'Photos', path: 'Photos', shared: false, shareName: null, previewShareName: 'dumpbox-Photos', readOnly: null },
    { name: 'Docs', path: 'Docs', shared: true, shareName: 'dumpbox-Docs', previewShareName: 'dumpbox-Docs', readOnly: true },
  ],
  shared: [], notes: [],
};
const nested = {
  ...tree, path: 'Photos', parent: '',
  entries: [{ name: 'Trip', path: 'Photos/Trip', shared: false, shareName: null, previewShareName: 'dumpbox-Photos-Trip', readOnly: null }],
};

const plan = {
  plan: { steps: [], installDepsAvailable: false },
  detect: { smbSoftware: { installed: true }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] }, accounts: [], passdb: { available: [] }, config: { unrelatedShares: [] } },
  bind: { ok: true, warnings: [], error: '' },
  enableState: { stage: 'applied', appliedAt: '2026-01-01T00:00:00.000Z', sudoMethod: 'pkexec', confPath: '/etc/samba/smb.conf.d/dumpbox.conf' },
  status: { code: 'operational', label: 'Enabled', tone: 'ok', detail: 'Sharing is on.' },
};
const health = {
  checkedAt: '2026-01-02T03:04:05.000Z', ok: false,
  checks: [
    { id: 'config', label: 'Configuration generation', status: 'ok', detail: '1 account share(s), 1 extra folder share(s)' },
    { id: 'passdb', label: 'Samba password database', status: 'skip', detail: 'Not verified (requires elevated privileges)' },
  ],
};

function mockRoutes(extra = {}) {
  global.fetch = vi.fn(url => {
    const u = String(url);
    let body = plan;
    if (u.includes('/admin/smb/folders?') || u.includes('/admin/smb/folders%3F')) body = { ok: true, tree: nested };
    else if (u.includes('/admin/smb/folders')) body = { ok: true, tree };
    else if (u.includes('/admin/smb/health')) body = { ok: true, health };
    for (const key of Object.keys(extra)) if (u.includes(key)) body = extra[key];
    return Promise.resolve({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  });
}

const baseS = {
  smb: {
    enabled: true, interfaces: ['127.0.0.1'], shareName: 'dumpbox', description: '',
    addressHints: ['192.168.1.5'], sharedFolders: [], sharedFolderOwner: 'admin',
    host: { installed: true, status: 'installed' },
    users: { configured: [{ username: 'alice' }] },
  },
};

const guard = fn => fn();

beforeEach(() => { vi.restoreAllMocks(); mockRoutes(); });

describe('SmbFolderTree', () => {
  it('shows the always-shared root and real folders, and expands nested levels', async () => {
    render(<SmbFolderTree owner="admin" value={[]} onChange={() => {}}/>);
    expect(await screen.findByText('Entire storage (own account)')).toBeTruthy();
    expect(screen.getByText('Photos')).toBeTruthy();
    expect(screen.getByText('Docs')).toBeTruthy();
    expect(screen.getByText('shared')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Expand Photos/i }));
    expect(await screen.findByText('Trip')).toBeTruthy();
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('path=Photos'))).toBe(true);
  });

  it('selects a folder as read-only by default and exposes the effective share name and users', async () => {
    const Host = () => {
      const [value, setValue] = useState([]);
      return <><SmbFolderTree owner="admin" value={value} onChange={setValue}/><output data-testid="value">{JSON.stringify(value)}</output></>;
    };
    render(<Host/>);
    await screen.findByText('Photos');
    fireEvent.click(within(screen.getByRole('tree')).getByRole('checkbox', { name: 'Photos' }));
    const value = JSON.parse(screen.getByTestId('value').textContent);
    expect(value).toEqual([{ path: 'Photos', readOnly: true, shareName: 'dumpbox-Photos' }]);
    expect(screen.getByText(/read-only for alice/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Allow changes/));
    expect(JSON.parse(screen.getByTestId('value').textContent)[0].readOnly).toBe(false);
  });

  it('surfaces folder loading failures with a retry action', async () => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'This folder could not be read' }), text: async () => '{}' }));
    render(<SmbFolderTree owner="admin" value={[]} onChange={() => {}}/>);
    expect(await screen.findByText(/This folder could not be read/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Retry/i })).toBeTruthy();
  });
});

describe('SmbCard manager additions', () => {
  it('saves selected shared folders with the rest of the configuration', async () => {
    const reloadCore = vi.fn();
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={reloadCore}/>);
    await screen.findByText('Photos');
    fireEvent.click(within(screen.getByRole('tree')).getByRole('checkbox', { name: 'Photos' }));
    fireEvent.click(screen.getByText('Advanced settings'));
    fireEvent.click(screen.getByRole('button', { name: /Save SMB settings/i }));
    await waitFor(() => expect(reloadCore).toHaveBeenCalled());
    const put = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/config') && init?.method === 'PUT');
    expect(put).toBeTruthy();
    const body = JSON.parse(put[1].body);
    expect(body.sharedFolders).toEqual([{ path: 'Photos', readOnly: true }]);
    expect(body.shareName).toBe('dumpbox');
  });

  it('runs a health check and renders each check with its status', async () => {
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()}/>);
    fireEvent.click(screen.getByRole('button', { name: /Run health check/i }));
    expect(await screen.findByText('Configuration generation')).toBeTruthy();
    expect(screen.getByText('Samba password database')).toBeTruthy();
    expect(screen.getByText(/1 extra folder share/)).toBeTruthy();
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/admin/smb/health'))).toBe(true);
  });

  it('starts the service only after an explicit action and posts the approval method', async () => {
    const push = vi.fn();
    render(<SmbCard s={baseS} working={false} guard={guard} push={push} reloadCore={vi.fn()}/>);
    fireEvent.click(await screen.findByRole('button', { name: /^Start$/i }));
    await waitFor(() => {
      const call = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/service') && init?.method === 'POST');
      expect(call).toBeTruthy();
      expect(JSON.parse(call[1].body)).toEqual({ action: 'start', sudoMethod: 'pkexec', confirm: true });
    });
    expect(push).toHaveBeenCalled();
  });

  it('routes Restart through the confirmation dialog; no Stop control exists; Reload acts immediately', async () => {
    const setDialog = vi.fn();
    render(<SmbCard s={baseS} working={false} guard={guard} setDialog={setDialog} reloadCore={vi.fn()}/>);
    expect(screen.queryByRole('button', { name: /^Stop$/i })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /^Restart$/i }));
    expect(setDialog).toHaveBeenCalled();
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/admin/smb/service'))).toBe(false);
    const config = setDialog.mock.calls[0][0].confirm;
    expect(config.tone).toBe('warn');
    await config.onConfirm();
    await waitFor(() => {
      const call = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/service') && init?.method === 'POST');
      expect(JSON.parse(call[1].body)).toEqual({ action: 'restart', sudoMethod: 'pkexec', confirm: true });
    });
    // Reload is a safe, targeted action and must not require confirmation.
    fireEvent.click(await screen.findByRole('button', { name: /^Reload$/i }));
    await waitFor(() => {
      const call = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/service') && init?.method === 'POST' && JSON.parse(init.body).action === 'reload');
      expect(JSON.parse(call[1].body)).toEqual({ action: 'reload', sudoMethod: 'pkexec', confirm: false });
    });
  });

  it('hides daemon-wide controls when the host serves unrelated Samba shares', async () => {
    const withUnrelated = { ...plan, detect: { ...plan.detect, config: { unrelatedShares: ['Movies'] } } };
    mockRoutes({ '/admin/smb/health': health, '/admin/smb/enable-plan': withUnrelated });
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()}/>);
    expect(await screen.findByText(/also serves other Samba shares \(Movies\)/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Start$/i }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: /^Restart$/i }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: /^Reload$/i }).disabled).toBe(false);
  });

  it('shows copyable connection instructions for iPad, Windows, macOS and Linux', async () => {
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()}/>);
    expect(await screen.findByText('iPad / iPhone')).toBeTruthy();
    expect(screen.getAllByText('smb://192.168.1.5/dumpbox-alice')).toHaveLength(3);
    expect(screen.getByText('\\\\192.168.1.5\\dumpbox-alice')).toBeTruthy();
    expect(screen.getByText('Windows')).toBeTruthy();
    expect(screen.getByText('Linux')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Copy/i }).length).toBeGreaterThanOrEqual(4);
  });
});

describe('OnboardingBanner', () => {
  it('offers setup and a safe skip path', async () => {
    const onSkip = vi.fn();
    render(<OnboardingBanner onSkip={onSkip}/>);
    expect(screen.getByText(/Share files over your network — optional/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Set up sharing$/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Skip for now$/i }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });
});
