import React, { useCallback, useEffect, useState } from 'react';
import {
  Apple, Check, Cloud, Copy, KeyRound, Laptop, Monitor, Plus, ShieldCheck, Smartphone, Trash2,
} from 'lucide-react';
import { Button, Card, Empty, ErrorState, Notice, Pill, Skeleton } from './admin-ui.jsx';
import { nativeServerPublicUrl } from './native-server-url.js';

const prefix = typeof location !== 'undefined' && (location.pathname.startsWith('/dumpbox/') || location.pathname === '/dumpbox') ? '/dumpbox' : '';

const api = async (route, options = {}) => {
  const response = await fetch(prefix + '/api' + route, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: options.json ? { 'Content-Type': 'application/json' } : undefined,
    body: options.json ? JSON.stringify(options.json) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || `Request failed (${response.status})`);
  return data;
};

// Canonical WebDAV collection URL always ends with "/" (GVFS/Nemo treat the
// trailing-slash form as the collection root).
const endpointFor = () => {
  const raw = window.__DUMPBOX_NATIVE__
    ? nativeServerPublicUrl('webdav')
    : `${location.origin}${prefix}/webdav`;
  return raw.replace(/\/?$/, '/');
};

const fmtDate = value => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

function CopyButton({ value, label = 'Copy', className = '' }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true); setFailed(false);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { setFailed(true); }
  };
  return <Button icon={copied ? Check : Copy} className={className} onClick={copy}>{copied ? 'Copied' : failed ? 'Copy failed' : label}</Button>;
}

/* ---------- WebDAV: service, device passwords and client instructions ---------- */
export default function WebdavPanel({ s, working, updateFeatures, setDialog }) {
  const enabled = Boolean(s?.features?.webdavEnabled);
  const endpoint = endpointFor();
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);
  const [confirmId, setConfirmId] = useState(null);
  const [formError, setFormError] = useState('');

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setList(null);
    setError('');
    try {
      const data = await api('/webdav/credentials');
      setList(data.credentials || []);
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => { if (enabled) load(); else { setList(null); setError(''); } }, [enabled, load]);

  const create = async event => {
    event.preventDefault();
    const name = label.trim();
    if (busy || !name) return;
    setBusy(true); setFormError('');
    try {
      const result = await api('/webdav/credentials', { method: 'POST', json: { label: name } });
      setCreated(result);
      setLabel('');
      await load({ quiet: true });
    } catch (e) { setFormError(e.message); }
    finally { setBusy(false); }
  };

  const revoke = async id => {
    setBusy(true); setFormError('');
    try {
      await api(`/webdav/credentials/${id}`, { method: 'DELETE' });
      setConfirmId(null);
      if (created?.id === id) setCreated(null);
      await load({ quiet: true });
    } catch (e) { setFormError(e.message); }
    finally { setBusy(false); }
  };

  const toggle = () => {
    if (!enabled) return updateFeatures({ webdavEnabled: true }, 'WebDAV turned on');
    return setDialog({ confirm: {
      title: 'Turn off WebDAV?',
      tone: 'warn',
      confirmLabel: 'Turn off WebDAV',
      body: 'Connected computers and apps will lose access until WebDAV is turned back on. Device passwords are kept.',
      onConfirm: () => updateFeatures({ webdavEnabled: false }, 'WebDAV turned off'),
    } });
  };

  const active = (list || []).filter(item => !item.revoked_at);
  const revoked = (list || []).filter(item => item.revoked_at);

  return <>
    <Card title="WebDAV" eyebrow="NETWORK SHARING" icon={Cloud}
      description="Secure file access for apps and computers using a device password."
      actions={<>
        <Pill tone={enabled ? 'ok' : 'off'}>{enabled ? 'On' : 'Off'}</Pill>
        <Button busy={working} onClick={toggle}>{enabled ? 'Turn off' : 'Turn on'}</Button>
      </>}>
      <div className="sa-endpoint"><code>{endpoint}</code><CopyButton value={endpoint} label="Copy address"/></div>
      <p className="sa-muted">The address is fixed by this server. Each device gets its own password below — your normal dumpbox account password is not used for WebDAV.</p>
      {!enabled && <Notice tone="info" title="WebDAV is off">Turn it on to create device passwords and connect a client.</Notice>}
    </Card>

    {enabled && <Card title="Device passwords" eyebrow="CREDENTIALS" icon={KeyRound}
      description="Create one password per device. A password is shown once and stored only as a hash."
      actions={<Pill tone={active.length ? 'ok' : 'off'}>{active.length} active</Pill>}>
      {created && <div className="sa-secret" role="status">
        <div className="sa-secret-head"><ShieldCheck size={17}/><b>Copy this password now</b></div>
        <p className="sa-muted">It cannot be shown again. Use the dumpbox username with this password, not your account password.</p>
        <dl className="sa-facts">
          <div><dt>Username</dt><dd className="mono">{created.username}</dd></div>
          <div><dt>Device password</dt><dd className="mono" data-testid="webdav-password">{created.token}</dd></div>
          <div><dt>Device</dt><dd>{created.label}</dd></div>
        </dl>
        <div className="sa-actions">
          <CopyButton value={created.token} label="Copy password"/>
          <CopyButton value={`${created.username}:${created.token}`} label="Copy username + password"/>
          <Button onClick={() => setCreated(null)}>Done</Button>
        </div>
      </div>}

      <form className="sa-inline-form" onSubmit={create}>
        <label className="sa-field">
          <span className="sa-field-label">Device name</span>
          <input value={label} maxLength={100} required placeholder="e.g. Mint laptop, iPad"
            onChange={event => setLabel(event.target.value)} aria-describedby="webdav-label-hint"/>
        </label>
        <Button type="submit" variant="primary" icon={Plus} busy={busy} disabled={!label.trim()}>Create password</Button>
        <small id="webdav-label-hint" className="sa-muted">A name helps you recognise the device later.</small>
      </form>
      {formError && <p className="sa-error" role="alert">{formError}</p>}

      {error ? <ErrorState error={error} onRetry={load}/>
        : list === null ? <Skeleton lines={2}/>
          : list.length === 0 ? <Empty icon={KeyRound} title="No device passwords yet">Create one above, then enter it in your WebDAV client.</Empty>
            : <>
              <ul className="sa-list sa-creds">
                {active.map(item => <li key={item.id} className="sa-cred">
                  <span className="sa-cred-icon" aria-hidden="true"><Laptop size={16}/></span>
                  <div className="sa-cred-copy"><b>{item.label}</b><span className="sa-muted">Created {fmtDate(item.created_at)}</span></div>
                  {confirmId === item.id
                    ? <div className="sa-cred-confirm">
                        <span>Revoke this password?</span>
                        <Button variant="danger" busy={busy} onClick={() => revoke(item.id)}>Revoke</Button>
                        <Button onClick={() => setConfirmId(null)}>Cancel</Button>
                      </div>
                    : <Button variant="danger" icon={Trash2} onClick={() => setConfirmId(item.id)}>Revoke</Button>}
                </li>)}
              </ul>
              {revoked.length > 0 && <details className="sa-details">
                <summary>Revoked passwords ({revoked.length})</summary>
                <ul className="sa-list sa-creds">
                  {revoked.map(item => <li key={item.id} className="sa-cred is-revoked">
                    <span className="sa-cred-icon" aria-hidden="true"><KeyRound size={16}/></span>
                    <div className="sa-cred-copy"><b>{item.label}</b><span className="sa-muted">Created {fmtDate(item.created_at)} · revoked {fmtDate(item.revoked_at)}</span></div>
                  </li>)}
                </ul>
              </details>}
            </>}
    </Card>}

    {enabled && <Card title="Connect a device" eyebrow="INSTRUCTIONS" icon={Monitor}
      description="Use the address above and one of the device passwords.">
      <dl className="sa-facts sa-dav-facts">
        <div><dt>Server</dt><dd className="mono">{(() => { try { return new URL(endpoint).hostname; } catch { return endpoint; } })()}</dd></div>
        <div><dt>Port</dt><dd className="mono">{(() => { try { const url = new URL(endpoint); return url.port || (url.protocol === 'https:' ? '443' : '80'); } catch { return '—'; } })()}</dd></div>
        <div><dt>Folder</dt><dd className="mono">{(() => { try { return new URL(endpoint).pathname; } catch { return '/webdav/'; } })()}</dd></div>
        <div><dt>Security</dt><dd>{endpoint.startsWith('https:') || endpoint.startsWith('davs:') ? 'Encrypted (HTTPS)' : 'Plain HTTP'}</dd></div>
      </dl>
      <div className="sa-dav-clients">
        <details open><summary><Laptop size={15}/> Linux Mint · Files (Nemo)</summary>
          <ol className="sa-steps">
            <li>Open <b>Files</b> → <b>File</b> → <b>Connect to Server…</b></li>
            <li>Server: <code>{(() => { try { return new URL(endpoint).hostname; } catch { return 'your server'; } })()}</code></li>
            <li>Port: <code>{(() => { try { const url = new URL(endpoint); return url.port || (url.protocol === 'https:' ? '443' : '80'); } catch { return '8444'; } })()}</code> · Type: <b>Secure WebDAV (HTTPS)</b></li>
            <li>Folder: <code>{(() => { try { return new URL(endpoint).pathname; } catch { return '/webdav/'; } })()}</code></li>
            <li>Username: your dumpbox username · Password: the <b>device password</b> created above.</li>
          </ol>
          <p className="sa-muted">Choose “Forget password immediately” only if you do not want Nemo to remember it.</p>
        </details>
        <details><summary><Monitor size={15}/> Windows</summary>
          <p className="sa-muted">Map a network drive to <code>{endpoint}</code>, or use “Add a network location”. Sign in with your dumpbox username and a device password.</p>
        </details>
        <details><summary><Apple size={15}/> macOS</summary>
          <p className="sa-muted">Finder → Go → Connect to Server… → enter <code>{endpoint}</code>, then use your dumpbox username and a device password.</p>
        </details>
        <details><summary><Smartphone size={15}/> iPad and iPhone</summary>
          <p className="sa-muted">Files app → Browse → ••• → Connect to Server → enter the server address and path, then your dumpbox username and a device password.</p>
        </details>
        <details><summary><Smartphone size={15}/> Android</summary>
          <p className="sa-muted">Use a WebDAV-capable file manager and enter <code>{endpoint}</code> with your dumpbox username and a device password.</p>
        </details>
      </div>
      <Notice tone="info" title="Account password vs device password">WebDAV uses your dumpbox <b>username</b> with a generated <b>device password</b>. Revoking a device password disconnects only that device.</Notice>
    </Card>}
  </>;
}
