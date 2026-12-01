import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
afterEach(cleanup);

const pdfState = { doc: null, error: null };
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: ({ url }) => ({
    promise: new Promise((resolve, reject) => {
      if (pdfState.error) return reject(new Error(pdfState.error));
      pdfState.doc = {
        numPages: 3,
        getPage: n => Promise.resolve({
          getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
          render: () => ({ cancel: () => {}, promise: Promise.resolve() }),
        }),
      };
      resolve(pdfState.doc);
    }),
    destroy: () => {},
  }),
}));

import PdfViewer from '../src/PdfViewer.jsx';

describe('PdfViewer', () => {
  beforeEach(() => { pdfState.doc = null; pdfState.error = null; });

  afterEach(() => { vi.restoreAllMocks(); });

  it('shows loading state while not loaded', () => {
    render(<PdfViewer src="/preview/1" name="a.pdf" onDownload={() => {}} />);
    expect(screen.getByText(/Loading PDF/)).toBeTruthy();
  });

  it('renders page navigation and download controls after load', async () => {
    render(<PdfViewer src="/preview/1" name="a.pdf" onDownload={() => {}} />);
    await waitFor(() => expect(screen.getByText(/1 \/ 3/)).toBeTruthy());
    expect(screen.getByLabelText('Previous page')).toBeTruthy();
    expect(screen.getByLabelText('Next page')).toBeTruthy();
    expect(screen.getByLabelText('Zoom in')).toBeTruthy();
    expect(screen.getByLabelText('Zoom out')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Download/ }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByLabelText('Next page'));
    await waitFor(() => expect(screen.getByText(/2 \/ 3/)).toBeTruthy());
  });

  it('calls onDownload from the toolbar', async () => {
    const onDownload = vi.fn();
    render(<PdfViewer src="/preview/1" name="a.pdf" onDownload={onDownload} />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Download/ }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole('button', { name: /Download/ })[0]);
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('shows an error with a download fallback when loading fails', async () => {
    pdfState.error = 'boom';
    render(<PdfViewer src="/preview/1" name="a.pdf" onDownload={() => {}} />);
    await waitFor(() => expect(screen.getByText(/Could not preview/)).toBeTruthy());
    expect(screen.getByText('Download')).toBeTruthy();
  });
});
