import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Isolate the component from the real gateway: only the two calls made on an
// automatic reconnect are stubbed, so the test proves URL state is applied
// without touching auth state.
const calls = [];
vi.mock('../src/ui.jsx', () => ({
  api: async (url, options = {}) => {
    calls.push({ url, options });
    if (url === '/dumpbox/api/native/connect') {
      return { data: { connected: true, server: 'http://127.0.0.1:3070/dumpbox' } };
    }
    if (url === '/dumpbox/api/native/state') {
      // Server confirms the URL but reports no valid session.
      return { data: { connected: true, authenticated: false, server: 'http://127.0.0.1:3070/dumpbox', user: null } };
    }
    throw new Error(`unexpected call ${url}`);
  }
}));

// The component must be imported after the mock is registered.
const { default: NativeConnection } = await import('../src/NativeConnection.jsx');

describe('native remembered-server auto connect', () => {
  beforeEach(() => { calls.length = 0; localStorage.clear(); });
  afterEach(() => cleanup());

  it('auto-connects to the remembered URL once and shows the sign-in form', async () => {
    const onState = vi.fn();
    render(
      <NativeConnection
        connection={{ connected: false, authenticated: false, server: 'http://127.0.0.1:3070/dumpbox', user: null }}
        onState={onState}
      />
    );
    await waitFor(() => {
      expect(calls.some((call) => call.url === '/dumpbox/api/native/connect')).toBe(true);
    });
    const connectCalls = calls.filter((call) => call.url === '/dumpbox/api/native/connect');
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].options.json.serverUrl).toBe('http://127.0.0.1:3070/dumpbox');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    // A remembered URL never bypasses authentication.
    expect(onState).toHaveBeenCalledWith(
      expect.objectContaining({ connected: true, authenticated: false })
    );
  });

  it('does not auto-connect on first launch with no remembered server', async () => {
    render(<NativeConnection connection={{ connected: false, authenticated: false, server: null, user: null }} />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((call) => call.url === '/dumpbox/api/native/connect')).toHaveLength(0);
    expect(await screen.findByText('Connect to your server')).toBeTruthy();
  });
});
