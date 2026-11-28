import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Auth, SessionError } from '../src/main.jsx';

afterEach(cleanup);

const json = (obj, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(obj),
  json: async () => obj,
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('Auth', () => {
  it('shows setup form on a fresh install and posts to /api/setup', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(json({ user: { id: 1 } })));
    global.fetch = fetchMock;
    const onDone = vi.fn();
    render(<Auth setup onDone={onDone} />);
    expect(screen.getByRole('heading',{name:'Create your account'})).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/dumpbox/api/setup');
    expect(JSON.parse(init.body)).toEqual({ username: 'admin', password: 'secret1' });
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ id: 1 }));
  });

  it('shows sign-in for an existing install and posts to /api/login', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(json({ ok: true, user: { id: 1 } })));
    global.fetch = fetchMock;
    const onDone = vi.fn();
    render(<Auth setup={false} onDone={onDone} />);
    expect(screen.getByRole('heading',{name:'Sign in'})).toBeTruthy();
    expect(screen.queryByText('Create your account')).toBeNull();
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/dumpbox/api/login');
    expect(JSON.parse(init.body)).toEqual({ username: 'admin', password: 'secret1' });
    await waitFor(() => expect(onDone).toHaveBeenCalledWith({ id: 1 }));
  });

  it('shows an error and stays on sign-in when login fails', async () => {
    global.fetch = vi.fn(() => Promise.resolve(json({ error: 'Invalid login' }, 401)));
    const onDone = vi.fn();
    render(<Auth setup={false} onDone={onDone} />);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Invalid login')).toBeTruthy();
    expect(screen.getByRole('heading',{name:'Sign in'})).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('SessionError', () => {
  it('renders the message and retries via onRetry', async () => {
    const onRetry = vi.fn();
    render(<SessionError message="Could not reach the DumpBox server. Check that it is running, then try again." onRetry={onRetry} />);
    expect(screen.getByText(/Could not reach the DumpBox server/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
