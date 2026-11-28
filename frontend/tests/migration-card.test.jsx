import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationCard } from '../src/admin.jsx';

const jsonResponse = (body, status = 200) => Promise.resolve({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
});

const okGuard = action => action();

const emptyHistory = { latest: null, history: [] };
const cutoverReady = {
  latest: {
    id: 'job1', state: 'cutover_ready', progress: 18, total: 18, updatedAt: '2026-11-13T10:00:00.000Z',
    counts: { files: 2, bytes: 18, orphans: 0, emptyDirs: 0 }
  },
  history: [{ id: 'job1', state: 'cutover_ready', updatedAt: '2026-11-13T10:00:00.000Z' }]
};

describe('MigrationCard', () => {
  let fetchMock;
  let setDialog;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    setDialog = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows a loading skeleton then the empty state', async () => {
    fetchMock.mockResolvedValue(jsonResponse(emptyHistory));
    render(<MigrationCard working={false} guard={okGuard} setDialog={setDialog} />);
    expect(screen.getByText('Storage migration')).toBeTruthy();
    await screen.findByText('No migration has been run here yet');
  });

  it('prevents duplicate submission while an operation is running', async () => {
    let release;
    fetchMock.mockImplementation((url, options) => {
      if (options?.method === 'POST' && url.endsWith('/migration/inventory')) {
        return new Promise(resolve => {
          release = () => resolve(jsonResponse({ ok: true }, 200));
        });
      }
      return Promise.resolve(jsonResponse(emptyHistory));
    });

    render(<MigrationCard working={false} guard={okGuard} setDialog={setDialog} />);
    await screen.findByText('No migration has been run here yet');

    const start = screen.getByRole('button', { name: 'Start inventory' });
    fireEvent.click(start);
    await waitFor(() => expect(start.disabled).toBe(true));

    fireEvent.click(start);
    const inventoryCalls = fetchMock.mock.calls.filter(([url, options]) =>
      options?.method === 'POST' && url.endsWith('/migration/inventory'));
    expect(inventoryCalls).toHaveLength(1);

    release();
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(screen.getByRole('button', { name: 'Start inventory' })).toBeTruthy();
  });

  it('requires explicit confirmation before cutover and posts confirm:true once', async () => {
    fetchMock.mockImplementation((url, options) => {
      if (options?.method === 'POST' && url.endsWith('/migration/cutover')) {
        const body = JSON.parse(options.body);
        expect(body.confirm).toBe(true);
        return Promise.resolve(jsonResponse({ ok: true }, 200));
      }
      return Promise.resolve(jsonResponse(cutoverReady));
    });

    render(<MigrationCard working={false} guard={okGuard} setDialog={setDialog} />);
    await screen.findByRole('button', { name: 'Switch storage' });

    fireEvent.click(screen.getByRole('button', { name: 'Switch storage' }));
    expect(setDialog).toHaveBeenCalledTimes(1);
    const confirmPayload = setDialog.mock.calls[0][0].confirm;
    expect(confirmPayload.confirmLabel).toBe('Switch storage now');

    const cutoverCallsBefore = fetchMock.mock.calls.filter(([url, options]) =>
      options?.method === 'POST' && url.endsWith('/migration/cutover'));
    expect(cutoverCallsBefore).toHaveLength(0);

    await confirmPayload.onConfirm();
    await waitFor(() => {
      const calls = fetchMock.mock.calls.filter(([url, options]) =>
        options?.method === 'POST' && url.endsWith('/migration/cutover'));
      expect(calls).toHaveLength(1);
    });
  });

  it('redacts filesystem paths in failure messages', async () => {
    const failed = {
      latest: { id: 'j', state: 'failed', error: 'ENOENT: cannot move /var/lib/dumpbox/active/u1/x.bin', updatedAt: '2026-11-13T10:00:00.000Z', counts: { files: 1, bytes: 1 } },
      history: [{ id: 'j', state: 'failed', updatedAt: '2026-11-13T10:00:00.000Z', error: '/var/lib/dumpbox/active/u1/x.bin missing' }]
    };
    fetchMock.mockResolvedValue(jsonResponse(failed));
    render(<MigrationCard working={false} guard={okGuard} setDialog={setDialog} />);
    await screen.findByText('Migration could not complete');
    expect(screen.queryByText(/\/var\/lib\/dumpbox/)).toBeNull();
    expect(screen.getAllByText(/\[path redacted\]/).length).toBeGreaterThan(0);
  });

  it('recovers from an expired session on history load', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Session expired — sign in again.' }, 401));
    render(<MigrationCard working={false} guard={okGuard} setDialog={setDialog} />);
    await screen.findByText('Session expired — sign in again.');
    await waitFor(() => expect(screen.getByRole('button')).toBeTruthy());
  });

  it('refreshes history after a successful operation', async () => {
    let inventoryDone = false;
    fetchMock.mockImplementation((url, options) => {
      if (options?.method === 'POST' && url.endsWith('/migration/inventory')) {
        inventoryDone = true;
        return Promise.resolve(jsonResponse({ ok: true }, 200));
      }
      if ((!options?.method || options.method === 'GET') && url.endsWith('/migration/history')) {
        // History responses: empty before the run, then a copying job after.
        return Promise.resolve(jsonResponse(inventoryDone ? {
          latest: { id: 'job1', state: 'copying', progress: 0, total: 1, updatedAt: '2026-11-13T10:00:00.000Z', counts: { files: 1, bytes: 1 } },
          history: [{ id: 'job1', state: 'copying', updatedAt: '2026-11-13T10:00:00.000Z' }]
        } : emptyHistory));
      }
      return Promise.resolve(jsonResponse(emptyHistory));
    });

    render(<MigrationCard working={false} guard={okGuard} setDialog={setDialog} />);
    await screen.findByText('No migration has been run here yet');

    fireEvent.click(screen.getByRole('button', { name: 'Start inventory' }));
    await screen.findByText('Preparing copies');

    const historyCalls = fetchMock.mock.calls.filter(([url, options]) =>
      (!options?.method || options.method === 'GET') && String(url).endsWith('/migration/history'));
    expect(historyCalls.length).toBeGreaterThanOrEqual(2); // initial load + refresh after POST
    expect(historyCalls[historyCalls.length - 1]).toBeTruthy();
  });
});
