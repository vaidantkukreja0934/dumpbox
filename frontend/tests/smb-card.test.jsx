import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { SmbCard } from '../src/admin.jsx';

afterEach(cleanup);

const baseS = {
  smb: {
    enabled: true,
    interfaces: ['127.0.0.1'],
    shareName: 'dumpbox',
    addressHints: ['192.168.1.5'],
    host: { installed: false, status: 'not-installed', serviceStatus: 'not-probed' },
    users: { configured: [] },
    pendingCommands: ['export SMB_PW=…'],
  },
};
const guard = fn => fn();

const defaultPlan = {
  plan: { steps: [], installDepsAvailable: false },
  detect: { smbSoftware: { installed: true }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] }, accounts: [], passdb: { available: null, reason: 'requires-root' } },
  bind: { ok: true, warnings: [], error: '' },
  enableState: null,
};

const openAdvanced = (container) => {
  const summary = screen.getByText('Advanced settings');
  fireEvent.click(summary);
  return container.querySelector('details.sa-details');
};

beforeEach(() => {
  vi.restoreAllMocks();
  global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(defaultPlan), json: async () => defaultPlan }));
});

describe('SmbCard readiness states', () => {
  const planFor = accounts => ({ ...defaultPlan, detect: { ...defaultPlan.detect, accounts, passdb: { available: null, reason: 'requires-root' } } });
  const sWith = configured => ({ ...baseS, smb: { ...baseS.smb, users: { configured } } });

  it('shows Samba account ready when passdb confirms the Unix account', async () => {
    const plan = planFor([{ username: 'alice', unixUsername: 'alice', exists: true, uid: 1000 }]);
    plan.detect.passdb = { available: ['alice'] };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    render(<SmbCard s={sWith([{ username: 'alice' }])} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    await waitFor(() => expect(screen.getByText('Samba account ready (password set)')).toBeTruthy());
  });

  it('flags provisioning required when the backend confirms passdb actually lacks the account', async () => {
    const plan = planFor([{ username: 'alice', unixUsername: 'alice', exists: true, uid: 1000 }]);
    plan.detect.passdb = { available: [] };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    render(<SmbCard s={sWith([{ username: 'alice' }])} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    await waitFor(() => expect(screen.getByText('Samba account missing — provisioning required')).toBeTruthy());
  });

  it('rejects root Unix accounts instead of ever provisioning them', async () => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(planFor([{ username: 'root', unixUsername: 'root', exists: true, uid: 0 }])), json: async () => planFor([{ username: 'root', unixUsername: 'root', exists: true, uid: 0 }]) }));
    render(<SmbCard s={sWith([{ username: 'root' }])} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    await waitFor(() => expect(screen.getByText('Root account rejected')).toBeTruthy());
  });
});
describe('SmbCard', () => {
  it('renders the main toggle with a status pill', async () => {
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    expect(screen.getAllByText('SMB File Sharing').length).toBeGreaterThan(0);
    expect(screen.getByText('Status')).toBeTruthy();
    // plan resolves with no journal -> needs setup
    expect(await screen.findByText('Needs setup')).toBeTruthy();
    expect(screen.queryByText('Setup status')).toBeNull(); // old staged view gone
  });

  it('shows Disabled when sharing is off', () => {
    const s = { ...baseS, smb: { ...baseS.smb, enabled: false } };
    render(<SmbCard s={s} working={false} guard={guard} reloadCore={vi.fn()} />);
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByText(/Sharing is off/)).toBeTruthy();
  });

  it('shows an empty state when no SMB users exist', () => {
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    expect(screen.getByText('No SMB users yet')).toBeTruthy();
  });

  it('validates the add-user form incl password confirmation before submit', async () => {
    const reloadCore = vi.fn();
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={reloadCore} />);
    const userInput = screen.getByLabelText('New SMB username');
    const passInput = screen.getByLabelText('New SMB password');
    const confirmInput = screen.getByLabelText('Confirm new SMB password');
    const add = screen.getByRole('button', { name: /Add user/i });

    expect(add.disabled).toBe(true);
    fireEvent.change(userInput, { target: { value: 'alice' } });
    fireEvent.change(passInput, { target: { value: 'longenough1' } });
    expect(add.disabled).toBe(true); // confirm missing
    fireEvent.change(confirmInput, { target: { value: 'different1' } });
    expect(add.disabled).toBe(true); // mismatch
    fireEvent.change(confirmInput, { target: { value: 'longenough1' } });
    expect(add.disabled).toBe(false);

    fireEvent.click(add);
    await waitFor(() => expect(reloadCore).toHaveBeenCalled());
    const post = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/users') && init?.method === 'PUT');
    expect(post).toBeTruthy();
    expect(JSON.parse(post[1].body)).toEqual({ username: 'alice', password: 'longenough1' });
  });

  it('keeps advanced settings collapsed by default; opens and saves config', async () => {
    const reloadCore = vi.fn();
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={reloadCore} />);
    const details = container.querySelector('details.sa-details');
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    openAdvanced(container);
    expect(details.open).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Save SMB settings/i }));
    await waitFor(() => expect(reloadCore).toHaveBeenCalled());
    const put = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/config') && init?.method === 'PUT');
    expect(put).toBeTruthy();
  });

  it('renders one-click host setup affordances inside Advanced', async () => {
    const plan = {
      plan: {
        steps: [
          { id: 'samba-installed', label: 'Samba installed', required: true, satisfied: false, detail: 'not found' },
          { id: 'config-include', label: 'DumpBox share config applied', required: true, satisfied: false },
        ],
        installDepsAvailable: true,
      },
      detect: { smbSoftware: { installed: false }, elevation: { methods: ['pkexec', 'sudo'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] } },
      bind: { ok: true, warnings: ['Only loopback is trusted — LAN clients will not be able to connect.'], error: '' },
      enableState: null,
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    openAdvanced(container);
    expect(await screen.findByText('Samba installed')).toBeTruthy();
    expect(screen.getByText(/Install Samba automatically/)).toBeTruthy();
    expect(screen.getByText('Approval method')).toBeTruthy();
    const enable = await screen.findByRole('button', { name: /Enable SMB on this computer/i });
    expect(enable.disabled).toBe(false);
  });

  it('posts enable with the chosen approval method and refreshes', async () => {
    const reloadCore = vi.fn();
    const plan = {
      plan: { steps: [], installDepsAvailable: true },
      detect: { smbSoftware: { installed: false }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] } },
      bind: { ok: true, warnings: [], error: '' },
      enableState: null,
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={reloadCore} />);
    openAdvanced(container);
    const enable = await screen.findByRole('button', { name: /Enable SMB on this computer/i });
    fireEvent.click(enable);
    await waitFor(() => expect(reloadCore).toHaveBeenCalled());
    const enableCall = global.fetch.mock.calls.find(([url]) => String(url).includes('/admin/smb/enable') && !String(url).includes('enable-plan'));
    expect(enableCall).toBeTruthy();
    const [, init] = enableCall;
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ sudoMethod: 'pkexec', installDeps: true });
  });

  it('shows active/Enabled state when the host journal says applied', async () => {
    const plan = {
      plan: { steps: [], installDepsAvailable: false },
      detect: { smbSoftware: { installed: true }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] } },
      bind: { ok: true, warnings: [], error: '' },
      enableState: { stage: 'applied', appliedAt: '2026-11-16T00:00:00Z', sudoMethod: 'pkexec', confPath: '/etc/samba/smb.conf.d/dumpbox.conf' },
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    expect(await screen.findByText('Enabled')).toBeTruthy();
    openAdvanced(container);
    expect(screen.getByText('SMB is active on this computer')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Enable SMB on this computer/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Disable SMB on this computer/i })).toBeTruthy();
  });

  it('disables one-click enable when no trusted network resolves', async () => {
    const plan = {
      plan: { steps: [], installDepsAvailable: true },
      detect: { smbSoftware: { installed: false }, elevation: { methods: ['pkexec'] }, networks: { privateV4: [], tailscaleV4: [] } },
      bind: { ok: false, warnings: [], error: 'Network "10.0.0.0/8" does not overlap any address on this host' },
      enableState: null,
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    openAdvanced(container);
    expect(await screen.findByText(/No trusted network configured/)).toBeTruthy();
    const enable = await screen.findByRole('button', { name: /Enable SMB on this computer/i });
    expect(enable.disabled).toBe(true);
  });

  it('shows Enabled for an externally deployed host without an app journal, honestly', async () => {
    const plan = {
      plan: { steps: [], installDepsAvailable: false },
      detect: { smbSoftware: { installed: true }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] } },
      bind: { ok: true, warnings: [], error: '' },
      enableState: null,
      status: { code: 'operational-external', label: 'Enabled', tone: 'ok', detail: 'The host configuration is present (deployed outside DumpBox, e.g. scripts/prod-smb-apply.js).', nextAction: null, verified: 'not-verified' },
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    const { container } = render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    expect(await screen.findByText('Enabled')).toBeTruthy();
    openAdvanced(container);
    expect(screen.getByText('SMB is active on this computer')).toBeTruthy();
    expect(screen.getAllByText(/deployed outside DumpBox/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Disable SMB on this computer/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Enable SMB on this computer/i })).toBeNull();
  });

  it('shows the backend-reported reason label when setup is incomplete', async () => {
    const plan = {
      plan: { steps: [], installDepsAvailable: false },
      detect: { smbSoftware: { installed: true }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] } },
      bind: { ok: true, warnings: [], error: '' },
      enableState: null,
      status: { code: 'config-not-applied', label: 'Needs setup', tone: 'warn', detail: 'The DumpBox share configuration is not applied to Samba yet.', nextAction: 'Run “Enable SMB on this computer”.', verified: null },
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    expect(await screen.findByText('Needs setup')).toBeTruthy();
    expect(screen.getByText(/not applied to Samba yet/)).toBeTruthy();
  });

  it('keeps the four add-user fields in order with accessible labels and the action last', () => {
    render(<SmbCard s={baseS} working={false} guard={guard} reloadCore={vi.fn()} />);
    const userInput = screen.getByLabelText('New SMB username');
    const passInput = screen.getByLabelText('New SMB password');
    const confirmInput = screen.getByLabelText('Confirm new SMB password');
    const add = screen.getByRole('button', { name: /Add user/i });
    const after = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(after(userInput, passInput)).toBe(true);
    expect(after(passInput, confirmInput)).toBe(true);
    expect(after(confirmInput, add)).toBe(true);
    expect(passInput.type).toBe('password');
    expect(confirmInput.type).toBe('password');
  });

  it('enforces the responsive add-user grid layout contract in server-admin.css', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'server-admin.css'), 'utf8');
    /* Three equal fields, action on its own row; stacks below a 920px admin
       container (container query, not viewport — the Settings modal padding
       and navs make the real pane much narrower than the viewport). */
    expect(css).toContain('.sa-form-two.is-add-user{grid-template-columns:repeat(3,minmax(0,1fr));align-items:end}');
    expect(css).toContain('.sa-form-two.is-add-user>*{min-width:0}');
    expect(css).toContain('.sa-form-two.is-add-user .sa-actions{grid-column:1/-1;justify-content:flex-end}');
    expect(css).toContain('@container sa (max-width:920px){\n  .sa-form-two.is-add-user{grid-template-columns:1fr}');
  });

  it('provisions host SMB accounts with ephemeral passwords', async () => {
    const plan = {
      plan: {
        steps: [
          { id: 'host-accounts', label: 'Samba host accounts provisioned', required: true, satisfied: false, detail: 'Missing on host: alice' },
        ],
        installDepsAvailable: false,
      },
      detect: { smbSoftware: { installed: true }, elevation: { methods: ['pkexec'] }, networks: { privateV4: ['192.168.1.5'], tailscaleV4: [] }, accounts: [{ username: 'alice', unixUsername: 'alice', exists: true, uid: 1001 }], passdb: { available: [] } },
      bind: { ok: true, warnings: [], error: '' },
      enableState: null,
    };
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, text: async () => JSON.stringify(plan), json: async () => plan }));
    const s = { ...baseS, smb: { ...baseS.smb, users: { configured: [{ username: 'alice' }] } } };
    const { container } = render(<SmbCard s={s} working={false} guard={guard} reloadCore={vi.fn()} />);
    openAdvanced(container);
    expect(await screen.findByText('Set SMB passwords for host accounts')).toBeTruthy();
    const pw1 = screen.getByLabelText('Provision SMB password alice');
    const cf = screen.getByLabelText('Confirm provision SMB password alice');
    const btn = screen.getByRole('button', { name: /Provision SMB host accounts/i });
    expect(btn.disabled).toBe(true);
    fireEvent.change(pw1, { target: { value: 'longenough1' } });
    expect(btn.disabled).toBe(true); // confirm missing
    fireEvent.change(cf, { target: { value: 'longenough1' } });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => {
      const call = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/provision'));
      expect(call).toBeTruthy();
      expect(call[1].method).toBe('POST');
      expect(JSON.parse(call[1].body)).toEqual({ passwords: { alice: 'longenough1' } });
    });
  });
});
describe('SmbCard password change', () => {
  const sWithAlice = { ...baseS, smb: { ...baseS.smb, users: { configured: [{ username: 'alice' }] } } };
  const changeFetch = (overrides = {}) => vi.fn((url, init) => {
    const u = String(url);
    if (u.includes('/admin/smb/users/') && init?.method === 'POST') {
      const body = overrides.post || { ok: true, verified: true };
      const status = overrides.status != null ? overrides.status : 200;
      return Promise.resolve({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => defaultPlan, text: async () => JSON.stringify(defaultPlan) });
  });

  it('offers a change-password action per configured SMB user', async () => {
    global.fetch = changeFetch();
    render(<SmbCard s={sWithAlice} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    expect(screen.getByRole('button', { name: 'Change SMB password for alice' })).toBeTruthy();
  });

  it('validates new/confirm inputs before submitting', async () => {
    global.fetch = changeFetch();
    render(<SmbCard s={sWithAlice} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Change SMB password for alice' }));
    const pw = screen.getByLabelText('New SMB password for alice');
    const cf = screen.getByLabelText('Confirm new SMB password for alice');
    const submit = screen.getByRole('button', { name: /Change password/i });
    expect(submit.disabled).toBe(true);
    fireEvent.change(pw, { target: { value: 'LongPass1' } });
    expect(submit.disabled).toBe(true); // confirm missing
    fireEvent.change(cf, { target: { value: 'OtherPass1' } });
    expect(submit.disabled).toBe(true); // mismatch
    fireEvent.change(cf, { target: { value: 'LongPass1' } });
    expect(submit.disabled).toBe(false);
  });

  it('posts only the new password and confirms success after reload', async () => {
    const reloadCore = vi.fn();
    const push = vi.fn();
    global.fetch = changeFetch();
    render(<SmbCard s={sWithAlice} working={false} guard={guard} reloadCore={reloadCore} push={push}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Change SMB password for alice' }));
    fireEvent.change(screen.getByLabelText('New SMB password for alice'), { target: { value: 'NewSmbPass1' } });
    fireEvent.change(screen.getByLabelText('Confirm new SMB password for alice'), { target: { value: 'NewSmbPass1' } });
    fireEvent.click(screen.getByRole('button', { name: /Change password/i }));
    await waitFor(() => expect(reloadCore).toHaveBeenCalled());
    const post = global.fetch.mock.calls.find(([url, init]) => String(url).includes('/admin/smb/users/alice/password') && init?.method === 'POST');
    expect(post).toBeTruthy();
    expect(JSON.parse(post[1].body)).toEqual({ password: 'NewSmbPass1' });
    expect(push).toHaveBeenCalledWith(expect.stringContaining('alice'));
    expect(screen.queryByLabelText('New SMB password for alice')).toBeNull(); // form closed
  });

  it('toggles visibility of the new password fields', async () => {
    global.fetch = changeFetch();
    render(<SmbCard s={sWithAlice} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Change SMB password for alice' }));
    expect(screen.getByLabelText('New SMB password for alice').type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Show new password for alice' }));
    expect(screen.getByLabelText('New SMB password for alice').type).toBe('text');
  });

  it('shows an inline error when the backend rejects the change', async () => {
    global.fetch = changeFetch({ post: { error: { code: 'INVALID_REQUEST', message: 'The current SMB password is incorrect.' } }, status: 400 });
    render(<SmbCard s={sWithAlice} working={false} guard={guard} reloadCore={() => {}} toast={() => {}}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Change SMB password for alice' }));
    fireEvent.change(screen.getByLabelText('New SMB password for alice'), { target: { value: 'NewSmbPass1' } });
    fireEvent.change(screen.getByLabelText('Confirm new SMB password for alice'), { target: { value: 'NewSmbPass1' } });
    fireEvent.click(screen.getByRole('button', { name: /Change password/i }));
    await waitFor(() => expect(screen.getByText('The current SMB password is incorrect.')).toBeTruthy());
    expect(screen.getByLabelText('New SMB password for alice')).toBeTruthy(); // form stays open
  });
});
