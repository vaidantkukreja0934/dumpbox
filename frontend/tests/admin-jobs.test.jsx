import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { JobsPanel } from '../src/admin.jsx';

afterEach(cleanup);
const guard = fn => fn();
const setDialog = vi.fn();

const payload = { jobs: [
  { id: 10, type: 'maintenance.expire-links', status: 'pending', attempts: 0, max_attempts: 5, available_at: Date.now() + 60_000, updated_at: Date.now(), last_error: null, cancel_requested_at: null },
  { id: 9, type: 'maintenance.cleanup-staged-uploads', status: 'succeeded', attempts: 1, max_attempts: 5, available_at: Date.now(), updated_at: Date.now(), last_error: null, cancel_requested_at: null },
  { id: 8, type: 'storage.integrity', status: 'failed', attempts: 5, max_attempts: 5, available_at: Date.now(), updated_at: Date.now(), last_error: 'disk full', cancel_requested_at: null },
] };

const mockFetch = () => {
  global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload }));
};

beforeEach(() => {
  vi.restoreAllMocks();
  setDialog.mockClear();
});

describe('JobsPanel', () => {
  it('shows friendly job labels with the technical id secondary', async () => {
    mockFetch();
    render(<JobsPanel guard={guard} setDialog={setDialog}/>);
    await waitFor(() => expect(screen.getByText('Expire share links')).toBeTruthy());
    expect(screen.getByText('Clean up stale upload staging')).toBeTruthy();
    expect(screen.getByText('#10')).toBeTruthy();
    expect(screen.getByText('Storage integrity check')).toBeTruthy();
    expect(screen.getByText('disk full')).toBeTruthy();
  });

  it('labels a future-dated pending job as scheduled, not failed or stuck', async () => {
    mockFetch();
    render(<JobsPanel guard={guard} setDialog={setDialog}/>);
    await waitFor(() => expect(screen.getByText('Scheduled')).toBeTruthy());
    expect(screen.getByText('0/5')).toBeTruthy();
    expect(screen.queryByText('pending')).toBeNull();
    expect(screen.queryByText('Pending')).toBeNull();
  });

  it('keeps the cancel action on pending jobs only', async () => {
    mockFetch();
    render(<JobsPanel guard={guard} setDialog={setDialog}/>);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Cancel' }).length).toBe(1));
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    expect(setDialog).toHaveBeenCalledTimes(1);
  });
});
