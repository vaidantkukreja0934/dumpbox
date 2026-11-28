import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SetupGuide, QuotaCard } from '../src/admin.jsx';

const baseS = {
  health: { database: 'ready', storage: 'ready', freePercent: 40 },
  features: { webdavEnabled: false, dropRoomsEnabled: true, localDropEnabled: true, registrationEnabled: false },
  smb: { enabled: false, provisioned: false, host: { installed: false, status: 'not-installed', serviceStatus: 'not-probed' }, users: { configured: [] } },
  storage: { currentPath: '/data/storage' },
};

const baseSystem = { data: { disk: { total: 1000000000000, free: 400000000000 } } };
const noDisk = { data: { disk: null } };

afterEach(cleanup);

describe('SetupGuide', () => {
  it('marks setup steps done when the server is healthy', () => {
    render(<SetupGuide s={baseS} system={baseSystem} users={{}} userList={[{ id: 2, username: 'alice' }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getAllByText('Done').length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText('Server is healthy')).not.toBeNull();
    expect(screen.getByText('You are signed in as an administrator.')).not.toBeNull();
    expect(screen.getByText(/1 account on this server/)).not.toBeNull();
  });

  it('shows Not started when accounts are missing', () => {
    render(<SetupGuide s={baseS} system={baseSystem} users={{}} userList={[]} meId={1} goto={vi.fn()}/>);
    expect(screen.getByText('Add the first account so people can use dumpbox.')).not.toBeNull();
  });

  it('shows a pending storage step when disk data is missing', () => {
    render(<SetupGuide s={baseS} system={noDisk} users={{}} userList={[{ id: 2 }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getByText('Could not read drive capacity.')).not.toBeNull();
  });

  it('flags attention when storage health is not ready', () => {
    render(<SetupGuide s={{ ...baseS, health: { database: 'ready', storage: 'attention', freePercent: 40 } }} system={baseSystem} users={{}} userList={[{ id: 2 }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getAllByText('Needs attention').length).toBeGreaterThan(0);
  });

  it('Connect devices shows Not started when no service is enabled', () => {
    render(<SetupGuide s={baseS} system={baseSystem} users={{}} userList={[{ id: 2 }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getByText('No file-access service is switched on yet.')).not.toBeNull();
  });

  it('Connect devices is done when WebDAV is enabled', () => {
    const s = { ...baseS, features: { ...baseS.features, webdavEnabled: true } };
    render(<SetupGuide s={s} system={baseSystem} users={{}} userList={[{ id: 2 }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getByText('WebDAV is on — add a device password and configure a client to connect.')).not.toBeNull();
  });

  it('Connect devices is partial when SMB is enabled but the host is not provisioned', () => {
    const s = { ...baseS, smb: { enabled: true, provisioned: false, host: { installed: true, status: 'installed', serviceStatus: 'not-probed' }, users: { configured: [{ username: 'alice' }] } } };
    render(<SetupGuide s={s} system={baseSystem} users={{}} userList={[{ id: 2 }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getByText('Partly set up')).not.toBeNull();
    expect(screen.getByText(/host has not been provisioned yet/)).not.toBeNull();
  });

  it('Connect devices is done when SMB is provisioned', () => {
    const s = { ...baseS, smb: { enabled: true, provisioned: true, host: { installed: true, status: 'installed', serviceStatus: 'active' }, users: { configured: [{ username: 'alice' }] } } };
    render(<SetupGuide s={s} system={baseSystem} users={{}} userList={[{ id: 2 }]} meId={1} goto={vi.fn()}/>);
    expect(screen.getByText('SMB sharing is configured and provisioned.')).not.toBeNull();
  });

  it('offers a backup action that links to Storage', () => {
    const goto = vi.fn();
    render(<SetupGuide s={baseS} system={baseSystem} users={{}} userList={[{ id: 2 }]} meId={1} goto={goto}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Open backups' }));
    expect(goto).toHaveBeenCalledWith('storage');
  });

  it('setup steps link to their sections', () => {
    const goto = vi.fn();
    render(<SetupGuide s={baseS} system={baseSystem} users={{}} userList={[]} meId={1} goto={goto}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Manage accounts' }));
    expect(goto).toHaveBeenCalledWith('accounts');
    fireEvent.click(screen.getByRole('button', { name: 'Set up services' }));
    expect(goto).toHaveBeenCalledWith('services');
  });
});

describe('QuotaCard', () => {
  beforeEach(() => {
    global.fetch = vi.fn().mockImplementation((input) => {
      const route = typeof input === 'string' ? input : input.url;
      if (route.includes('/admin/storage/capabilities')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ projectQuota: { available: false, filesystem: 'ext4' }, usersWithProjectIds: 0, usersWithoutProjectIds: 2 }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
  });
  afterEach(() => { delete global.fetch; });

  it('reports reservation-based enforcement when kernel quotas are inactive', async () => {
    render(<QuotaCard/>);
    expect(await screen.findByText('Enforced by dumpbox itself (reservation-based accounting), for every account.')).not.toBeNull();
    expect(await screen.findByText('Not active on this filesystem (ext4).')).not.toBeNull();
    expect(await screen.findByText(/Not configured or verified on this host/)).not.toBeNull();
  });

  it('does not claim kernel enforcement when supported and mapped', async () => {
    global.fetch = vi.fn().mockImplementation((input) => {
      const route = typeof input === 'string' ? input : input.url;
      if (route.includes('/admin/storage/capabilities')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ projectQuota: { available: true, filesystem: 'ext4', projectQuotaMounted: true }, usersWithProjectIds: 2, usersWithoutProjectIds: 0 }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
    render(<QuotaCard/>);
    expect(await screen.findByText('Enforced by dumpbox itself (reservation-based accounting), for every account.')).not.toBeNull();
    expect(await screen.findByText('Detected — ext4 with project quotas mounted.')).not.toBeNull();
    expect(await screen.findByText('2 of 2 accounts have project IDs.')).not.toBeNull();
    expect(await screen.findByText('Not configured or verified on this host. Detecting support or recording project IDs is not proof of kernel enforcement.')).not.toBeNull();
  });
});
