import { describe, expect, it } from 'vitest';
import { nativeServerPublicUrl, validateNativeServerUrl } from '../src/native-server-url.js';

describe('native server URL validation', () => {
  it('normalizes HTTPS hosts and preserves a deployment subpath', () => {
    expect(validateNativeServerUrl('example.com/dumpbox/')).toBe('https://example.com/dumpbox');
    expect(validateNativeServerUrl('https://files.example.net:8443/dumpbox')).toBe('https://files.example.net:8443/dumpbox');
  });
  it('allows HTTP only for local and private network addresses', () => {
    for (const address of ['http://localhost:8080', 'http://192.168.1.20:3000', 'http://10.0.0.4', 'http://100.80.1.5', 'http://[::1]:3000', 'http://[fd12::2]']) {
      expect(validateNativeServerUrl(address)).toMatch(/^http:\/\//);
    }
  });
  it('rejects unsafe schemes, public HTTP and URL-embedded credentials', () => {
    for (const address of ['ftp://example.com', 'http://example.com', 'http://[2001:db8::1]', 'http://0.0.0.0', 'https://user:pass@example.com', 'https://example.com/?x=1', 'https://example.com/#a', 'https://example.com:99999']) {
      expect(() => validateNativeServerUrl(address)).toThrow();
    }
  });
});

describe('native public links', () => {
  it('uses the configured remote server path instead of the loopback gateway', () => {
    window.__DUMPBOX_NATIVE__ = true;
    localStorage.setItem('dumpbox.native.servers', JSON.stringify(['https://files.example.net:8443/dumpbox']));
    expect(nativeServerPublicUrl('s/share-token')).toBe('https://files.example.net:8443/dumpbox/s/share-token');
    delete window.__DUMPBOX_NATIVE__;
    localStorage.clear();
  });
  it('uses the normal web application URL outside the native shell', () => {
    delete window.__DUMPBOX_NATIVE__;
    expect(nativeServerPublicUrl('r/ABC123')).toBe(`${window.location.origin}/dumpbox/r/ABC123`);
  });
});
