import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareCenter } from '../src/main.jsx';

const jsonResponse = (body, status = 200) => Promise.resolve({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
  json: async () => body
});

const emptyShares = { data: [] };

// Minimal XMLHttpRequest stand-in so the This Device upload pipeline completes
// inside jsdom without a real server. Fires onload with 201 + a confirmed file id.
// Captures the sent FormData so tests can assert a real File (not a queue wrapper) is appended.
const makeFakeXHR = (onSend = () => {}) => {
  class FakeXHR {
    constructor() {
      this.upload = {};
      this.status = 0;
      this.responseText = '';
    }
    open() {}
    send(fd) {
      onSend(fd);
      setTimeout(() => {
        this.status = 201;
        this.responseText = JSON.stringify({ ok: true, ids: [42], folder: '' });
        if (typeof this.onload === 'function') this.onload();
      }, 0);
    }
    abort() {}
  }
  return FakeXHR;
};

describe('ShareCenter sources (original two-source contract)', () => {
  let fetchMock;
  let toast;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    toast = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const openNewShare = async () => {
    render(<ShareCenter selection={[]} toast={toast} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /New Share/i }));
    await screen.findByRole('tab', { name: /dumpbox Files/i });
  };

  it('shows exactly the two original source tabs: DumpBox Files and This Device', async () => {
    fetchMock.mockResolvedValue(jsonResponse(emptyShares));
    await openNewShare();
    expect(screen.getByRole('tab', { name: /dumpbox Files/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /This Device/i })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /Server Folders/i })).toBeNull();
  });

  it('DumpBox Files with no selection shows the original empty state and Choose in Files', async () => {
    fetchMock.mockResolvedValue(jsonResponse(emptyShares));
    const onBrowse = vi.fn();
    render(<ShareCenter selection={[]} toast={toast} onBrowse={onBrowse} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /New Share/i }));
    await screen.findByText(/Nothing selected yet\. Choose files or folders in dumpbox, then press Share\./i);
    fireEvent.click(screen.getByRole('button', { name: /Choose in Files/i }));
    expect(onBrowse).toHaveBeenCalled();
  });

  it('DumpBox Files with a selection shows chosen chips and creates a share with those ids', async () => {
    fetchMock.mockResolvedValue(jsonResponse(emptyShares));
    const selection = [
      { type: 'file', id: 1, name: 'hello.txt', Icon: () => null },
      { type: 'folder', id: 7, name: 'Clients', Icon: () => null }
    ];
    render(<ShareCenter selection={selection} toast={toast} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /Share Selection \(2\)/i }));
    await screen.findByText('hello.txt');
    expect(screen.getByText('Clients')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Create Share/i }).at(-1));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, o]) => o?.method === 'POST');
      expect(post).toBeTruthy();
      const body = JSON.parse(post[1].body);
      expect(body.files).toEqual([1]);
      expect(body.folders).toEqual([7]);
    });
  });

  it('This Device opens the native picker and uploads selected local files before sharing', async () => {
    vi.stubGlobal('XMLHttpRequest', makeFakeXHR());
    fetchMock.mockImplementation((url, options) => {
      if (options?.method === 'POST' && url.endsWith('/dumpbox/api/shares')) {
        return jsonResponse({ share: { token: 'tok', name: 'one.txt' } });
      }
      return jsonResponse(emptyShares);
    });
    await openNewShare();
    fireEvent.click(screen.getByRole('tab', { name: /This Device/i }));
    const input = document.querySelector('input[type="file"]');
    expect(input).toBeTruthy();
    const file = new File(['hello'], 'one.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText(/ready/i)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Upload & Create Share/i }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, o]) => o?.method === 'POST' && String(o.body).includes('42'));
      expect(post).toBeTruthy();
      expect(toast).toHaveBeenCalledWith('Files uploaded and shared', 'ok');
    });
  });

  it('This Device appends the real File to FormData, not a queue-item wrapper', async () => {
    const sent = [];
    vi.stubGlobal('XMLHttpRequest', makeFakeXHR(fd => sent.push(fd)));
    fetchMock.mockResolvedValue(jsonResponse(emptyShares));
    await openNewShare();
    fireEvent.click(screen.getByRole('tab', { name: /This Device/i }));
    const input = document.querySelector('input[type="file"]');
    const file = new File(['hello'], 'real-file.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText(/ready/i)).toBeTruthy());
    expect(sent.length).toBeGreaterThan(0);
    const appended = sent[0].get('files');
    expect(appended).toBeInstanceOf(File);
    expect(appended.name).toBe('real-file.txt');
  });

  it('source tabs use a two equal-width single-row grid (CSS contract)', () => {
    const fs = require('node:fs');
    const nodePath = require('node:path');
    const css = fs.readFileSync(nodePath.join(process.cwd(), 'src', 'style.css'), 'utf8');
    const sourceBlock = css.match(/\.sc-source\{[^}]*\}/s)?.[0] || '';
    expect(sourceBlock).toContain('grid-template-columns:repeat(2,minmax(0,1fr))');
    const buttonBlock = css.match(/\.sc-source button\{[^}]*\}/s)?.[0] || '';
    expect(buttonBlock).toContain('min-width:0');
    expect(buttonBlock).toContain('white-space:nowrap');
  });

  it('switching between DumpBox Files and This Device preserves selection and queued device files', async () => {
    vi.stubGlobal('XMLHttpRequest', makeFakeXHR());
    fetchMock.mockImplementation((url, options) => {
      if (options?.method === 'POST' && url.endsWith('/dumpbox/api/shares')) {
        return jsonResponse({ share: { token: 'tok', name: 'one.txt' } });
      }
      return jsonResponse(emptyShares);
    });
    const selection = [
      { type: 'file', id: 1, name: 'hello.txt', Icon: () => null }
    ];
    render(<ShareCenter selection={selection} toast={toast} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /Share Selection \(1\)/i }));
    await screen.findByText('hello.txt');

    fireEvent.click(screen.getByRole('tab', { name: /This Device/i }));
    const input = document.querySelector('input[type="file"]');
    fireEvent.change(input, { target: { files: [new File(['hi'], 'two.txt')] } });
    await waitFor(() => expect(screen.getByText(/ready/i)).toBeTruthy());

    fireEvent.click(screen.getByRole('tab', { name: /dumpbox Files/i }));
    expect(screen.getByText('hello.txt')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /This Device/i }));
    expect(screen.getByText('two.txt')).toBeTruthy();
  });
});
