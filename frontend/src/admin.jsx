import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, Archive, ArrowDownToLine, Ban, Check, ChevronRight, ClipboardList, Copy, Database, Eye, EyeOff, FileText, FolderCog, FolderOpen, HardDrive, KeyRound, ListChecks,
  Network, Pencil, Play, Plus, Power, RefreshCw, RotateCcw, Search, Server, ShieldCheck, Square, Trash2, Upload, UserCheck, UserCog, UserPlus, Users, Wifi, XCircle, Globe,
} from 'lucide-react';
import {
  Button, Card, ConfirmDialog, Dialog, Empty, ErrorState, Field, Menu, Notice, PageHead, Pill, Progress, Segmented, Skeleton, Stat, Switch,
  Tabs, ToastLayer, cx, formatBytes, formatDate, formatRelative, useToasts,
} from './admin-ui.jsx';
import WebdavPanel from './network-webdav.jsx';

/* ==========================================================================
   dumpbox → Settings → Server Admin
   One app, one session, one theme. This component renders INSIDE the Settings
   pane: it has no shell of its own, no sign-in, no theme switch and no
   appearance preferences. Colours, radii and surfaces come from the active
   skin through server-admin.css.
   ========================================================================== */

export const ADMIN_USERNAME_PATTERN = '[A-Za-z0-9_.\\-]+';

const prefix = typeof location !== 'undefined' && (location.pathname.startsWith('/dumpbox/') || location.pathname === '/dumpbox') ? '/dumpbox' : '';

class ApiError extends Error {
  constructor(message, status, code, data) { super(message); this.status = status; this.code = code; this.data = data; }
}

const api = async (route, options = {}) => {
  const response = await fetch(prefix + '/api' + route, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: options.json ? { 'Content-Type': 'application/json' } : undefined,
    body: options.json ? JSON.stringify(options.json) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new ApiError(message || `Request failed (${response.status})`, response.status, data.code || data.error?.code, data);
  }
  return data;
};

/* Independent resource loader: one failing endpoint never blanks the whole console. */
function useResource(route, { enabled = true } = {}) {
  const [state, setState] = useState({ data: null, error: null, status: 0, loading: enabled });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!route) return null;
    if (!quiet) setState(current => ({ ...current, loading: true }));
    try {
      const data = await api(route);
      if (alive.current) setState({ data, error: null, status: 200, loading: false });
      return data;
    } catch (error) {
      if (alive.current) setState(current => ({ data: quiet ? current.data : null, error: error.message, status: error.status || 0, loading: false }));
      return null;
    }
  }, [route]);
  useEffect(() => { if (enabled) load(); }, [enabled, load]);
  return { ...state, reload: load, setData: data => setState(current => ({ ...current, data })) };
}

const NAV = [
  { id: 'overview', label: 'Overview', icon: Activity, group: 'Server' },
  { id: 'accounts', label: 'Accounts', icon: Users, group: 'Server' },
  { id: 'storage', label: 'Storage', icon: HardDrive, group: 'Data' },
  { id: 'sharing', label: 'Network sharing', icon: Wifi, group: 'Data' },
  { id: 'services', label: 'Services', icon: Network, group: 'System' },
  { id: 'activity', label: 'Activity', icon: ListChecks, group: 'System' },
  { id: 'maintenance', label: 'Maintenance', icon: Server, group: 'System' },
];

const GB = 1073741824;
const EMPTY_SMB = Object.freeze({}); // stable identity while settings load, or effects that depend on it loop forever
const toGb = bytes => Math.max(1, Math.round(Number(bytes || 0) / GB));

const describeOwned = owned => Object.entries(owned || {}).filter(([, count]) => Number(count) > 0).map(([name, count]) => `${count} ${String(name).replace(/([A-Z])/g, ' $1').toLowerCase()}`).join(', ');

const SECTION_IDS = new Set(NAV.map(item => item.id));
const sectionFromHash = () => {
  const m = /^#admin-([a-z]+)$/.exec(window.location.hash || '');
  return m && SECTION_IDS.has(m[1]) ? m[1] : null;
};

export function OnboardingBanner({ onSkip }) {
  return <div className="sa-onboard" role="status">
    <FolderCog size={20} aria-hidden="true"/>
    <div className="sa-onboard-body">
      <b>Share files over your network — optional</b>
      <p className="sa-muted">dumpbox can serve a private SMB share so tablets, phones and computers on your network can open your files. It is off by default and you can skip it for now.</p>
    </div>
    <Button icon={FolderCog} onClick={() => { try { document.getElementById('smb-card-anchor')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* ignored */ } }}>Set up sharing</Button>
    <button type="button" className="sa-linkbtn" onClick={onSkip}>Skip for now</button>
  </div>;
}

/* One page failing to render must not blank the whole Server Admin. */
class PageBoundary extends React.Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error) { try { console.error('Server Admin page error', error); } catch { /* ignored */ } }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="sa-page"><ErrorState error="This page ran into a problem. Your data is safe. Try again, or open another section." onRetry={() => this.setState({ failed: false })}/></div>;
  }
}

export function AdminApp({ embedded = true, user = null }) {
  const { toasts, push, dismiss } = useToasts();
  const [page, setPageRaw] = useState(() => sectionFromHash() || 'overview');
  const [dialog, setDialog] = useState(null);
  const [working, setWorking] = useState(false);
  const [meId, setMeId] = useState(user?.id ?? null);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);

  const setPage = useCallback(next => {
    setPageRaw(next);
    try { window.history.replaceState(null, '', `#admin-${next}`); } catch { /* ignored */ }
  }, []);

  useEffect(() => {
    const onHash = () => {
      const next = sectionFromHash();
      if (next) setPageRaw(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const overview = useResource('/admin/overview');
  const system = useResource('/system');
  const storage = useResource('/storage');
  const users = useResource('/admin/users');
  const settings = useResource('/admin/settings');
  const runtime = useResource('/admin/runtime');

  useEffect(() => {
    if (meId != null) return;
    api('/session').then(data => setMeId(data.user?.id ?? null)).catch(() => {});
  }, [meId]);

  const reloadCore = useCallback(() => Promise.all([overview, system, storage, users, settings, runtime].map(resource => resource.reload({ quiet: true }))), // eslint-disable-line react-hooks/exhaustive-deps
    [overview.reload, system.reload, storage.reload, users.reload, settings.reload, runtime.reload]);

  const move = settings.data?.storageMove;
  useEffect(() => {
    if (!['preparing', 'copying'].includes(move?.state)) return undefined;
    const timer = window.setInterval(() => settings.reload({ quiet: true }), 1400);
    return () => window.clearInterval(timer);
  }, [move?.state, settings.reload]);

  const denied = [overview, users, settings].some(resource => resource.status === 401 || resource.status === 403);
  const userList = users.data?.users || [];
  const s = settings.data;

  /* Runs an action with the shared busy flag + toasts. `quiet` leaves error reporting to the caller. */
  const guard = async (action, success, { quiet = false } = {}) => {
    setWorking(true);
    try { const result = await action(); if (success) push(success); return result; }
    catch (error) { if (!quiet) push(error.message, 'error'); throw error; }
    finally { setWorking(false); }
  };

  const updateFeatures = (patch, success) => guard(async () => {
    const result = await api('/admin/settings/features', { method: 'PATCH', json: patch });
    settings.setData(result.settings);
  }, success || 'Setting saved').catch(() => {});

  const skipSmbOnboarding = () => guard(async () => {
    await api('/admin/smb/onboarding', { method: 'PUT', json: { completed: true } });
    setOnboardingDismissed(true);
    await reloadCore();
  }, 'SMB setup skipped — you can enable it any time from Network sharing.').catch(() => {});

  const ctx = { push, setDialog, working, guard, meId, reloadCore, overview, system, storage, users, userList, settings, s, runtime, updateFeatures };
  const current = NAV.find(item => item.id === page);

  if (denied) return <div className="sa" data-embedded={embedded ? 'true' : undefined}><ErrorState denied/></div>;

  const needsAttention = attentionItems({ s, move }).length;

  return <div className="sa" data-embedded={embedded ? 'true' : undefined}>
    <nav className="sa-nav" aria-label="Server Admin sections">
      {NAV.map((item, index) => <React.Fragment key={item.id}>
        {(index === 0 || NAV[index - 1].group !== item.group) && <p className="sa-nav-caption">{item.group}</p>}
        <button type="button" className={cx('sa-nav-item', page === item.id && 'on')} aria-current={page === item.id ? 'page' : undefined} onClick={() => setPage(item.id)}>
          <item.icon size={17}/><span>{item.label}</span>
          {item.id === 'accounts' && overview.data && <em className="sa-count">{overview.data.users}</em>}
          {item.id === 'overview' && needsAttention > 0 && <em className="sa-count is-warn" aria-label={`${needsAttention} items need attention`}>{needsAttention}</em>}
          {item.id === 'sharing' && s?.smb && <><i className={cx('sa-navdot', s.smb.enabled && 'is-on')} aria-hidden="true"/><span className="sr-only">{s.smb.enabled ? 'On' : 'Off'}</span></>}
        </button>
      </React.Fragment>)}
    </nav>
    <div className="sa-main" role="region" aria-label={current?.label}>
      <PageBoundary key={page}>
      {page === 'overview' && <OverviewPage {...ctx} goto={setPage}/>}
      {page === 'accounts' && <AccountsPage {...ctx}/>}
      {page === 'storage' && <StoragePage {...ctx} goto={setPage}/>}
      {page === 'sharing' && <SharingPage {...ctx} goto={setPage} showOnboarding={!s?.smb?.onboardingCompleted && !onboardingDismissed} onSkipOnboarding={skipSmbOnboarding}/>}
      {page === 'services' && <ServicesPage {...ctx}/>}
      {page === 'activity' && <ActivityPage {...ctx}/>}
      {page === 'maintenance' && <MaintenancePage {...ctx}/>}
          </PageBoundary>
    </div>
    {dialog === 'create' && <CreateAccountDialog onClose={() => setDialog(null)} onCreated={() => { setDialog(null); reloadCore(); push('Account created'); }}/>}
    {dialog?.resetPassword && <ResetPasswordDialog account={dialog.resetPassword} onClose={() => setDialog(null)} onReset={() => { setDialog(null); reloadCore(); push('Password reset'); }}/>}
    {dialog?.confirm && <ConfirmDialog {...dialog.confirm} onClose={() => setDialog(null)}/>}
    <ToastLayer toasts={toasts} dismiss={dismiss}/>
  </div>;
}

/* ---------- derived health ---------- */

function attentionItems({ s, move }) {
  if (!s) return [];
  const items = [];
  if (s.health?.database !== 'ready') items.push({ tone: 'bad', title: 'File catalog needs attention', text: 'The database integrity check did not pass.', to: 'maintenance' });
  if (s.health?.storage !== 'ready') items.push({ tone: 'bad', title: 'Storage folder is not writable', text: 'dumpbox cannot read and write its storage folder.', to: 'storage' });
  if (s.health?.freePercent != null && s.health.freePercent < 5) items.push({ tone: 'bad', title: 'Drive almost full', text: `Only ${s.health.freePercent}% of the drive is free.`, to: 'storage' });
  else if (s.health?.freePercent != null && s.health.freePercent < 15) items.push({ tone: 'warn', title: 'Drive is getting full', text: `${s.health.freePercent}% of the drive is free.`, to: 'storage' });
  if (s.storage?.changePending && !move) items.push({ tone: 'warn', title: 'Storage location change pending', text: 'Restart dumpbox to start using the saved location.', to: 'storage' });
  if (s.features?.uploadLimitPending) items.push({ tone: 'warn', title: 'Upload limit awaiting restart', text: 'The saved limit takes effect after a restart.', to: 'storage' });
  if (move?.state === 'failed') items.push({ tone: 'bad', title: 'Storage move failed', text: move.error || 'The last move could not finish.', to: 'storage' });
  if (move?.state === 'ready-to-restart') items.push({ tone: 'warn', title: 'Storage copy ready', text: 'Restart dumpbox to finish moving storage.', to: 'storage' });
  return items;
}

const uptimeLabel = seconds => Number.isFinite(seconds) ? `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h ${Math.floor(seconds % 3600 / 60)}m` : '—';

/* Truthful service-state presentation (m12300): the backend may be healthy even
   when the systemd unit is inactive — dumpbox runs, the service does not. */
export function describeService(rt) {
  // Shared service-state classification used by Overview, Services and Maintenance:
  // managed-active / external-healthy / unhealthy / service-unavailable / manager-unavailable / unknown.
  if (!rt) return { loading: true, tone: 'off', category: 'loading', label: 'Checking…', hint: '' };
  if (!rt.supported) {
    if (rt.mode === 'external') return { tone: 'off', category: 'external-healthy', label: 'Managed by the host environment', hint: rt.reason || 'Service control is handled outside this installation.' };
    return { tone: 'warn', category: 'unknown', label: 'Service status unavailable', hint: rt.reason || 'Could not query the service manager.' };
  }
  switch (rt.mode) {
    case 'managed-running':
      return { tone: 'ok', category: 'managed-active', label: `systemd · ${rt.activeState || 'active'}${rt.subState ? ` (${rt.subState})` : ''}`, hint: 'The dumpbox service is running under systemd.', canStop: true };
    case 'external':
      if (rt.healthy) {
        return { tone: 'warn', category: 'external-healthy', label: 'Backend healthy · running outside systemd', hint: 'dumpbox is running, but not under the systemd service. Starting the service from here could launch a second instance on the same port, so service controls are hidden.', canStart: false, canStop: false };
      }
      return { tone: 'bad', category: 'unhealthy', label: 'Backend unhealthy', hint: rt.reason || 'The service is not running or not responding.', canStart: false, canStop: false };
    case 'managed-stopped':
      return { tone: 'warn', category: 'service-unavailable', label: 'Service not active', hint: 'The dumpbox service is installed but not running. Start it from its service manager — do not start a second instance.', canStart: false, canStop: false };
    case 'uninstalled':
      return { tone: 'off', category: 'service-unavailable', label: 'Service not installed', hint: rt.reason || 'dumpbox is running outside systemd. Install the provided service unit to manage it.' };
    case 'manager-unavailable':
      return { tone: 'warn', category: 'manager-unavailable', label: 'Backend healthy · service manager unavailable', hint: rt.reason || 'The systemd manager could not be contacted, so service controls are hidden.', canStart: false, canStop: false };
    case 'unavailable':
      return { tone: 'off', category: 'manager-unavailable', label: 'Service manager unavailable', hint: rt.reason || 'systemd is not installed on this host.', canStart: false, canStop: false };
    default:
      return { tone: 'warn', category: 'unknown', label: 'Service state unknown', hint: rt.reason || 'Check the service manager.' };
  }
}

/* ==========================================================================
   Guided setup / readiness
   Each step is derived from real server state. Nothing is marked complete
   without evidence, and host-dependent steps are labelled honestly.
   ========================================================================== */

const setupStepState = {
  done: { tone: 'ok', label: 'Done' },
  partial: { tone: 'warn', label: 'Partly set up' },
  pending: { tone: 'off', label: 'Not started' },
  attention: { tone: 'bad', label: 'Needs attention' },
  awaiting: { tone: 'info', label: 'Awaiting host setup' },
  loading: { tone: 'off', label: 'Checking…' },
};

function SetupGuide({ s, system, users, userList, meId, goto }) {
  if (!s) return <Card title="Get started" eyebrow="SETUP GUIDE" icon={ListChecks}><Skeleton lines={5}/></Card>;

  const disk = system.data?.disk;
  const storageReady = s.health?.storage === 'ready';
  const serverOk = s.health?.database === 'ready' && storageReady;
  const smb = s.smb || {};
  const webdavOn = !!s.features?.webdavEnabled;
  const smbOperational = smb.enabled && smb.host?.installed && smb.provisioned === true;

  const steps = [
    {
      id: 'health', icon: Activity,
      state: serverOk ? 'done' : 'attention',
      title: 'Server is healthy',
      text: serverOk ? 'Database and storage folder are responding.' : 'One or more health checks need attention.',
      action: { label: 'Show checks', to: 'overview' },
    },
    {
      id: 'storage', icon: HardDrive,
      state: disk ? (storageReady ? 'done' : 'attention') : 'pending',
      title: 'Storage is ready',
      text: disk ? `${formatBytes(disk.free)} free on the current drive.` : 'Could not read drive capacity.',
      action: { label: 'Storage details', to: 'storage' },
    },
    {
      id: 'admin', icon: ShieldCheck,
      state: meId != null ? 'done' : 'pending',
      title: 'Administrator account',
      text: meId != null ? 'You are signed in as an administrator.' : 'Sign in with an administrator account to manage this server.',
      action: null,
    },
    {
      id: 'people', icon: Users,
      state: userList.length > 0 ? 'done' : 'pending',
      title: 'People',
      text: userList.length > 0 ? `${userList.length} account${userList.length === 1 ? '' : 's'} on this server.` : 'Add the first account so people can use dumpbox.',
      action: { label: 'Manage accounts', to: 'accounts' },
    },
    {
      id: 'devices', icon: Network,
      state: webdavOn || smbOperational ? 'done' : (webdavOn || smb.enabled ? 'partial' : 'pending'),
      title: 'Connect devices',
      text: webdavOn || smbOperational
        ? (webdavOn ? 'WebDAV is on — add a device password and configure a client to connect.' : 'SMB sharing is configured and provisioned.')
        : (smb.enabled ? 'SMB sharing is enabled but the host has not been provisioned yet.' : 'No file-access service is switched on yet.'),
      action: { label: 'Set up services', to: 'services' },
    },
  ];

  return <Card title="Get started" eyebrow="SETUP GUIDE" icon={ListChecks} description="A quick, honest view of what is ready and what to configure next.">
    <ul className="sa-list">{steps.map(step => {
      const st = setupStepState[step.state] || setupStepState.loading;
      return <li key={step.id} className="sa-row">
        <span className="sa-step-icon" aria-hidden="true"><step.icon size={17}/></span>
        <div className="sa-row-main"><b>{step.title}</b><span className="sa-muted">{step.text}</span></div>
        <Pill tone={st.tone}>{st.label}</Pill>
        {step.action && <button type="button" className="sa-link" onClick={() => goto(step.action.to)}>{step.action.label}</button>}
      </li>;
    })}</ul>
    <div className="sa-row is-action">
      <div className="sa-row-main"><b>Backups</b><span className="sa-muted">Download a full backup before major changes — there is no automatic copy.</span></div>
      <Button icon={Archive} onClick={() => goto('storage')}>Open backups</Button>
    </div>
  </Card>;
}

/* ==========================================================================
   Overview
   ========================================================================== */

function OverviewPage({ overview, system, storage, users, userList, settings, s, runtime, goto, reloadCore, setDialog, push, guard, meId }) {
  const o = overview.data;
  const sys = system.data;
  const disk = sys?.disk;
  const diskUsed = disk ? Math.max(0, disk.total - disk.free) : 0;
  const files = Number(storage.data?.active?.n || 0);
  const trash = Number(storage.data?.trash?.n || 0);
  const other = Math.max(0, diskUsed - files - trash);
  const pct = n => disk?.total ? n / disk.total * 100 : 0;
  const attention = attentionItems({ s, move: s?.storageMove });
  const blocking = attention.some(item => item.tone === 'bad');
  const loading = overview.loading && !o;
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => { setRefreshing(true); await reloadCore(); setRefreshing(false); push('Server data refreshed'); };
  const admins = userList.filter(account => account.role === 'ADMIN' && account.enabled);
  const rt = runtime.data;
  const sv = describeService(rt);

  return <div className="sa-page">
    <PageHead title="Overview" description="Live status of this dumpbox server."
      actions={<><Pill tone={!s ? 'off' : blocking ? 'bad' : attention.length ? 'warn' : 'ok'}>{!s ? 'Checking…' : blocking ? 'Needs attention' : attention.length ? 'Attention suggested' : 'All systems ready'}</Pill>
        <Button icon={RefreshCw} busy={refreshing} onClick={refresh} aria-label="Refresh server data">Refresh</Button></>}/>

    {(overview.error || settings.error) && !loading && <ErrorState error={overview.error || settings.error} onRetry={reloadCore}/>}

    <div className="sa-stats">
      <Stat icon={Users} label="Accounts" loading={loading} value={o?.users ?? '—'} note={`${o?.enabled ?? 0} enabled · ${o?.admins ?? 0} admin${o?.admins === 1 ? '' : 's'}`}/>
      <Stat icon={HardDrive} label="Active files" loading={loading} value={formatBytes(o?.activeFiles?.bytes)} note={`${o?.activeFiles?.count ?? 0} files stored`}/>
      <Stat icon={Trash2} label="In Trash" loading={loading} value={formatBytes(o?.trash?.bytes)} note={`${o?.trash?.count ?? 0} files awaiting cleanup`}/>
      <Stat icon={KeyRound} label="Active shares" loading={loading} value={o?.activeShares ?? '—'} note="Links currently available"/>
    </div>

    {attention.length > 0 && <Card title="Needs your attention" eyebrow="ATTENTION" className="sa-attention">
      <ul className="sa-list">{attention.map(item => <li key={item.title} className="sa-row">
        <Pill tone={item.tone} dot>{item.tone === 'bad' ? 'Action needed' : 'Heads up'}</Pill>
        <div className="sa-row-main"><b>{item.title}</b><span className="sa-muted">{item.text}</span></div>
        <button type="button" className="sa-link" onClick={() => goto(item.to)}>Review</button>
      </li>)}</ul>
    </Card>}

    <SetupGuide s={s} system={system} users={users} userList={userList} meId={meId} goto={goto}/>

    <div className="sa-grid-2">
      <Card title="Server storage" eyebrow="CAPACITY" icon={HardDrive} actions={<button type="button" className="sa-link" onClick={() => goto('storage')}>Details</button>}>
        {system.loading && !disk ? <Skeleton/> : disk ? <>
          <p className="sa-bignum">{formatBytes(diskUsed)}<span> used of {formatBytes(disk.total)}</span></p>
          <Progress label={`${Math.round(pct(diskUsed))}% of the drive is used`} segments={[
            { key: 'files', pct: pct(files), title: `dumpbox files ${formatBytes(files)}` },
            { key: 'trash', pct: pct(trash), title: `Trash ${formatBytes(trash)}` },
            { key: 'other', pct: pct(other), title: `Other data ${formatBytes(other)}` }]}/>
          <ul className="sa-legend">
            <li><i className="seg-files"/>dumpbox files<b>{formatBytes(files)}</b></li>
            <li><i className="seg-trash"/>Trash<b>{formatBytes(trash)}</b></li>
            <li><i className="seg-other"/>Other data on this drive<b>{formatBytes(other)}</b></li>
            <li><i className="seg-free"/>Available<b>{formatBytes(disk.free)}</b></li>
          </ul>
        </> : <Empty icon={HardDrive} title="Disk information unavailable">The server could not read capacity for its storage drive.</Empty>}
      </Card>

      <Card title="Server status" eyebrow="HEALTH" icon={Activity}>
        <ul className="sa-checks">
          <HealthLine ok={s?.health?.database === 'ready'} loading={settings.loading && !s} label="File catalog" okText="Database is responding" badText="Integrity check failed"/>
          <HealthLine ok={s?.health?.storage === 'ready'} loading={settings.loading && !s} label="Storage folder" okText={s?.health?.freePercent != null ? `${s.health.freePercent}% free on this drive` : 'Readable and writable'} badText="Cannot read or write"/>
          <HealthLine tone={sv.tone} loading={runtime.loading && !rt} label="dumpbox service" okText={sv.label} badText={sv.label} hint={sv.hint}/>
        </ul>
        <dl className="sa-facts">
          <div><dt>Version</dt><dd>{sys?.version || '—'}</dd></div>
          <div><dt>Backend uptime</dt><dd>{sys ? uptimeLabel(sys.uptime) : '—'}</dd></div>
          <div><dt>Platform</dt><dd>{sys?.platform || '—'}</dd></div>
          <div><dt>Runtime</dt><dd>{sys?.node || '—'}</dd></div>
        </dl>
      </Card>
    </div>

    <div className="sa-grid-2">
      <Card title="Services" eyebrow="FEATURES" icon={Network} actions={<button type="button" className="sa-link" onClick={() => goto('services')}>Manage</button>}>
        {!s ? <Skeleton lines={3}/> : <ul className="sa-list is-compact">
          <ServiceLine name="WebDAV" on={s.features.webdavEnabled} meta={`${s.totals.activeWebdavCredentials} device keys`}/>
          <ServiceLine name="Drop Rooms" on={s.features.dropRoomsEnabled} meta={`${s.totals.activeRooms} active rooms`}/>
          <ServiceLine name="LocalDrop" on={s.features.localDropEnabled}/>
          <ServiceLine name="SMB" on={s.smb?.enabled} meta={s.smb?.enabled ? `Share “${s.smb?.shareName || 'dumpbox'}” · ${(s.smb?.addressHints || []).length} address${(s.smb?.addressHints || []).length === 1 ? '' : 'es'}` : undefined}/>
        </ul>}
      </Card>
      <Card title="Administrators" eyebrow="ACCESS" icon={ShieldCheck} actions={<button type="button" className="sa-link" onClick={() => goto('accounts')}>Manage accounts</button>}>
        {users.loading && !userList.length ? <Skeleton lines={2}/> : admins.length ? <ul className="sa-list is-compact">{admins.slice(0, 5).map(account => <li key={account.id} className="sa-row">
          <Avatar account={account}/><div className="sa-row-main"><b>{account.username}</b><span className="sa-muted">Last sign-in {formatRelative(account.lastLogin)}</span></div></li>)}</ul>
          : <Empty icon={ShieldCheck} title="No administrators found"/>}
      </Card>
    </div>

    <Card title="Quick actions" eyebrow="SHORTCUTS">
      <div className="sa-actions">
        <Button icon={UserPlus} variant="primary" onClick={() => setDialog('create')}>Add account</Button>
        <Button icon={Archive} onClick={() => goto('storage')}>Backup &amp; restore</Button>
        <Button icon={Wifi} onClick={() => goto('sharing')}>Network sharing</Button>
        <Button icon={FileText} onClick={() => goto('maintenance')}>View service logs</Button>
        {s?.restartAvailable && <Button icon={RefreshCw} onClick={() => setDialog({ confirm: restartConfirm({ guard, push }) })}>Restart server</Button>}
      </div>
    </Card>
  </div>;
}

const HealthLine = ({ ok, tone, loading, label, okText, badText, hint }) => {
  const level = tone || (ok === true ? 'ok' : ok === false ? 'bad' : 'off');
  return <li className="sa-check">
    <span className={cx('sa-check-dot', loading ? 'is-off' : level === 'ok' ? 'is-ok' : level === 'warn' ? 'is-warn' : level === 'bad' ? 'is-bad' : 'is-off')} aria-hidden="true">{loading ? '' : level === 'ok' ? <Check size={13}/> : level === 'bad' ? <XCircle size={13}/> : '–'}</span>
    <b>{label}</b><span className="sa-muted">{loading ? 'Checking…' : level === 'ok' ? okText : badText}</span>
    {hint && <small className="sa-check-hint">{hint}</small>}
  </li>;
};

const ServiceLine = ({ name, on, meta, onLabel = 'Enabled', offLabel = 'Disabled' }) => <li className="sa-row">
  <div className="sa-row-main"><b>{name}</b>{meta && <span className="sa-muted">{meta}</span>}</div><Pill tone={on ? 'ok' : 'off'}>{on ? onLabel : offLabel}</Pill>
</li>;

function Avatar({ account, size = '' }) {
  return account.avatar ? <img className={cx('sa-avatar', size)} src={account.avatar} alt=""/> : <span className={cx('sa-avatar', size)} aria-hidden="true">{account.username.slice(0, 1).toUpperCase()}</span>;
}

const restartConfirm = ({ guard, push }) => ({
  title: 'Restart dumpbox?', confirmLabel: 'Restart now', tone: 'warn',
  body: 'Active uploads and downloads will stop briefly while the server comes back online. This page reloads automatically.',
  onConfirm: async () => {
    await guard(() => api('/admin/server/restart', { method: 'POST', json: {} }));
    push('Restarting dumpbox…');
    window.setTimeout(() => window.location.reload(), 7000);
  },
});

/* ==========================================================================
   Accounts
   ========================================================================== */

function AccountsPage({ users, userList, meId, working, guard, setDialog, reloadCore, push }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const filtered = useMemo(() => userList.filter(account => {
    if (query.trim() && !account.username.toLowerCase().includes(query.trim().toLowerCase())) return false;
    if (filter === 'admins') return account.role === 'ADMIN';
    if (filter === 'users') return account.role === 'USER';
    if (filter === 'disabled') return !account.enabled;
    return true;
  }), [userList, query, filter]);

  const update = (account, changes, text) => guard(async () => { await api(`/admin/users/${account.id}`, { method: 'PATCH', json: changes }); await reloadCore(); }, text).catch(() => {});
  const confirm = config => setDialog({ confirm: config });

  const toggleEnabled = account => account.enabled
    ? confirm({ title: `Disable ${account.username}?`, tone: 'warn', confirmLabel: 'Disable account',
      body: `${account.username} will be signed out and cannot sign in again until the account is enabled. Their files stay on the server.`,
      onConfirm: () => update(account, { enabled: false }, 'Account disabled') })
    : update(account, { enabled: true }, 'Account enabled');

  const changeRole = account => {
    const promote = account.role !== 'ADMIN';
    confirm({ title: promote ? `Make ${account.username} an administrator?` : `Remove administrator access from ${account.username}?`, tone: 'warn', confirmLabel: promote ? 'Make administrator' : 'Make regular user',
      body: promote ? 'Administrators can manage accounts, storage, services and backups for the whole server.' : 'They keep their account and files but lose access to Server Admin.',
      onConfirm: () => update(account, { role: promote ? 'ADMIN' : 'USER' }, 'Role updated') });
  };

  const remove = account => confirm({ title: `Delete ${account.username}?`, tone: 'bad', confirmLabel: 'Delete account', requireText: account.username, eyebrow: 'PERMANENT ACTION',
    body: 'This permanently removes the account and its sign-in. dumpbox refuses to delete an account that still owns files, notes or other data, so move or remove those first.',
    onConfirm: async () => {
      try { await guard(async () => { await api(`/admin/users/${account.id}`, { method: 'DELETE' }); await reloadCore(); }, 'Account deleted', { quiet: true }); }
      catch (error) {
        const owned = describeOwned(error.data?.owned);
        push(error.code === 'USER_HAS_DATA' ? `${account.username} still owns ${owned || 'data'}. Move or remove it first.` : error.message, 'error');
        throw error;
      }
    } });

  return <div className="sa-page">
    <PageHead title="Accounts" description="Create accounts and manage access, roles and storage allowances."
      actions={<Button variant="primary" icon={UserPlus} onClick={() => setDialog('create')}>Add account</Button>}/>

    <Card flush className="sa-table-card">
      <div className="sa-toolbar">
        <label className="sa-search"><Search size={16} aria-hidden="true"/><input aria-label="Search accounts" placeholder="Find an account" value={query} onChange={event => setQuery(event.target.value)}/></label>
        <Segmented label="Filter accounts" value={filter} onChange={setFilter} items={[{ id: 'all', label: 'All' }, { id: 'admins', label: 'Admins' }, { id: 'users', label: 'Users' }, { id: 'disabled', label: 'Disabled' }]}/>
        <span className="sa-muted sa-count-label">{filtered.length} of {userList.length}</span>
      </div>
      {users.loading && !userList.length ? <div className="sa-pad"><Skeleton lines={4}/></div>
        : users.error && !userList.length ? <ErrorState error={users.error} onRetry={users.reload}/>
        : !filtered.length ? <Empty icon={Users} title={userList.length ? 'No accounts match' : 'No accounts yet'} action={query || filter !== 'all' ? <button type="button" className="btn sm" onClick={() => { setQuery(''); setFilter('all'); }}>Clear filters</button> : null}>{userList.length ? 'Try a different name or filter.' : 'Add the first account to get started.'}</Empty>
        : <div className="sa-tablewrap"><table className="sa-table">
          <thead><tr><th>Account</th><th>Role</th><th>Status</th><th>Storage quota</th><th>Last sign-in</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{filtered.map(account => {
            const self = account.id === meId;
            return <tr key={account.id}>
              <td data-label="Account"><div className="sa-person"><Avatar account={account}/><span><b>{account.username}{self && <em className="sa-you">You</em>}</b><small>Joined {formatDate(account.createdAt)}</small></span></div></td>
              <td data-label="Role"><Pill tone={account.role === 'ADMIN' ? 'info' : 'off'} icon={account.role === 'ADMIN' ? ShieldCheck : UserCog}>{account.role === 'ADMIN' ? 'Administrator' : 'User'}</Pill></td>
              <td data-label="Status"><Pill tone={account.enabled ? 'ok' : 'off'}>{account.enabled ? 'Enabled' : 'Disabled'}</Pill></td>
              <td data-label="Quota"><QuotaCell account={account} disabled={working} onSave={quotaGb => update(account, { quotaGb }, 'Quota updated')}/></td>
              <td data-label="Last sign-in" title={formatDate(account.lastLogin)}>{formatRelative(account.lastLogin)}</td>
              <td className="sa-cell-actions"><Menu label={`Actions for ${account.username}`} disabled={working} items={[
                { label: account.enabled ? 'Disable account' : 'Enable account', icon: account.enabled ? Ban : UserCheck, disabled: self, title: self ? 'You cannot disable your own account' : undefined, onSelect: () => toggleEnabled(account) },
                { label: account.role === 'ADMIN' ? 'Make regular user' : 'Make administrator', icon: ShieldCheck, disabled: self, title: self ? 'You cannot change your own role' : undefined, onSelect: () => changeRole(account) },
                { label: 'Reset password…', icon: KeyRound, onSelect: () => setDialog({ resetPassword: account }) },
                { label: 'Delete account…', icon: Trash2, danger: true, disabled: self, title: self ? 'You cannot delete your own account' : undefined, onSelect: () => remove(account) }]}/></td>
            </tr>;
          })}</tbody></table></div>}
    </Card>

    <Card title="Roles" eyebrow="PERMISSIONS" icon={ShieldCheck} description="dumpbox has two built-in roles. Fine-grained permissions are not part of the server yet.">
      <div className="sa-grid-2 is-tight">
        <div className="sa-role"><Pill tone="off" icon={UserCog}>User</Pill><p className="sa-muted">Manages their own files, shares, notes and Drop Rooms within their quota.</p></div>
        <div className="sa-role"><Pill tone="info" icon={ShieldCheck}>Administrator</Pill><p className="sa-muted">Everything a user can do, plus Server Admin: accounts, storage, services, backups and logs.</p></div>
      </div>
    </Card>
  </div>;
}

function QuotaCell({ account, disabled, onSave }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(toGb(account.quotaBytes)));
  useEffect(() => setValue(String(toGb(account.quotaBytes))), [account.quotaBytes]);
  const num = Number(value);
  const valid = Number.isFinite(num) && num >= 1 && num <= 10000;
  const save = async () => { if (!valid) return; await onSave(num); setEditing(false); };
  if (!editing) return <button type="button" className="sa-quota" disabled={disabled} onClick={() => setEditing(true)} aria-label={`Edit quota for ${account.username}, currently ${formatBytes(account.quotaBytes)}`}>{formatBytes(account.quotaBytes)}<Pencil size={12}/></button>;
  return <div className="sa-quota-edit">
    <input type="number" min="1" max="10000" aria-label={`${account.username} quota in GB`} autoFocus value={value} aria-invalid={!valid} onChange={event => setValue(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') save(); if (event.key === 'Escape') setEditing(false); }}/>
    <span>GB</span>
    <button type="button" className="sa-iconbtn is-ok" onClick={save} disabled={!valid || disabled || num * GB === Number(account.quotaBytes)} aria-label="Save quota"><Check size={15}/></button>
    <button type="button" className="sa-iconbtn" onClick={() => setEditing(false)} aria-label="Cancel"><XCircle size={15}/></button>
  </div>;
}

function ResetPasswordDialog({ account, onClose, onReset }) {
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ok = password.length >= 8 && password.length <= 1024;
  const submit = async event => {
    event.preventDefault();
    if (!ok || busy) return;
    setBusy(true); setError('');
    try { await api(`/admin/users/${account.id}`, { method: 'PATCH', json: { password } }); onReset(); }
    catch (err) { setError(err.message); setBusy(false); }
  };
  return <Dialog title={`Reset password for ${account.username}`} eyebrow="PASSWORD RESET" onClose={onClose} busy={busy}
    footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="primary" icon={KeyRound} busy={busy} disabled={!ok} onClick={submit}>Reset password</Button></>}>
    <form className="sa-form" onSubmit={submit}>
      <Field label="New password" hint="8–1024 characters. The account's other signed-in sessions will be ended and the person must sign in again with the new password." error={password && !ok ? 'Use at least 8 characters.' : ''}>
        <div className="sa-pw">
          <input data-autofocus type={show ? 'text' : 'password'} autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} maxLength={1024}/>
          <button type="button" className="sa-iconbtn sa-pw-toggle" onClick={() => setShow(v => !v)} aria-label={show ? 'Hide password' : 'Show password'}>{show ? 'Hide' : 'Show'}</button>
        </div>
      </Field>
      {error && <Notice tone="bad">{error}</Notice>}
      <button type="submit" hidden/>
    </form>
  </Dialog>;
}

function CreateAccountDialog({ onClose, onCreated }) {
  const [form, setForm] = useState({ username: '', password: '', role: 'USER', quotaGb: '50' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameOk = /^[A-Za-z0-9_.-]{3,32}$/.test(form.username);
  const passOk = form.password.length >= 8;
  const quotaOk = Number(form.quotaGb) >= 1 && Number(form.quotaGb) <= 10000;
  const submit = async event => {
    event.preventDefault();
    if (!nameOk || !passOk || !quotaOk || busy) return;
    setBusy(true); setError('');
    try { await api('/admin/users', { method: 'POST', json: { ...form, username: form.username.trim(), quotaGb: Number(form.quotaGb) } }); onCreated(); }
    catch (err) { setError(err.message); setBusy(false); }
  };
  const set = key => event => setForm({ ...form, [key]: event.target.value });
  return <Dialog title="Add an account" eyebrow="NEW ACCOUNT" onClose={onClose} busy={busy}
    footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="primary" icon={UserPlus} busy={busy} disabled={!nameOk || !passOk || !quotaOk} onClick={submit}>Create account</Button></>}>
    <form className="sa-form" onSubmit={submit}>
      <Field label="Username" hint="3–32 letters, numbers, dots, dashes or underscores." error={form.username && !nameOk ? 'Use 3–32 letters, numbers, dots, dashes or underscores.' : ''}><input data-autofocus autoComplete="off" value={form.username} onChange={set('username')} maxLength={32}/></Field>
      <Field label="Temporary password" hint="8 or more characters. Ask the person to change it after signing in." error={form.password && !passOk ? 'Use at least 8 characters.' : ''}><input type="password" autoComplete="new-password" value={form.password} onChange={set('password')}/></Field>
      <div className="sa-form-two">
        <Field label="Role"><select value={form.role} onChange={set('role')}><option value="USER">User</option><option value="ADMIN">Administrator</option></select></Field>
        <Field label="Storage quota (GB)" error={!quotaOk ? 'Between 1 and 10,000 GB.' : ''}><input type="number" min="1" max="10000" value={form.quotaGb} onChange={set('quotaGb')}/></Field>
      </div>
      {form.role === 'ADMIN' && <Notice tone="warn">Administrators can manage the whole server, including other accounts and backups.</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      <button type="submit" hidden/>
    </form>
  </Dialog>;
}

/* ==========================================================================
   Storage
   ========================================================================== */

function StoragePage({ system, storage, settings, s, working, guard, setDialog, push, updateFeatures, reloadCore, goto }) {
  const [tab, setTab] = useState('capacity');
  const disk = system.data?.disk;
  const diskUsed = disk ? Math.max(0, disk.total - disk.free) : 0;
  const files = Number(storage.data?.active?.n || 0);
  const trash = Number(storage.data?.trash?.n || 0);
  const other = Math.max(0, diskUsed - files - trash);
  const pct = n => disk?.total ? n / disk.total * 100 : 0;
  const move = s?.storageMove;
  const running = ['preparing', 'copying'].includes(move?.state);
  const [uploadMax, setUploadMax] = useState(20);
  const [retention, setRetention] = useState(30);
  useEffect(() => setUploadMax(s?.features?.uploadMaxGb ?? 20), [s?.features?.uploadMaxGb]);
  useEffect(() => setRetention(s?.features?.trashRetentionDays ?? 30), [s?.features?.trashRetentionDays]);
  const uploadOk = Number(uploadMax) >= 1 && Number(uploadMax) <= 1024;
  const retentionOk = retention !== '' && Number.isInteger(Number(retention)) && Number(retention) >= 0 && Number(retention) <= 3650;

  return <div className="sa-page">
    <PageHead title="Storage" description="Capacity, limits, where files live, and backups."/>
    {settings.error && !s && <ErrorState error={settings.error} onRetry={settings.reload}/>}
    <Tabs label="Storage sections" value={tab} onChange={setTab} items={[{ id: 'capacity', label: 'Capacity' }, { id: 'policy', label: 'Limits & Trash' }, { id: 'move', label: 'Location & backup' }]}/>

    {tab === 'capacity' && <>
    <div className="sa-grid-2">
      <Card title="Capacity" eyebrow="DISK" icon={HardDrive} description="Space on the drive dumpbox currently uses.">
        {system.loading && !disk ? <Skeleton/> : disk ? <>
          <p className="sa-bignum">{formatBytes(diskUsed)}<span> / {formatBytes(disk.total)}</span></p>
          <Progress label={`${Math.round(pct(diskUsed))}% used`} segments={[{ key: 'files', pct: pct(files) }, { key: 'trash', pct: pct(trash) }, { key: 'other', pct: pct(other) }]}/>
          <ul className="sa-legend">
            <li><i className="seg-files"/>Files in accounts<b>{formatBytes(files)}</b><small>{storage.data?.active?.c ?? 0} files</small></li>
            <li><i className="seg-trash"/>Trash<b>{formatBytes(trash)}</b><small>{storage.data?.trash?.c ?? 0} files</small></li>
            <li><i className="seg-other"/>Other data<b>{formatBytes(other)}</b></li>
            <li><i className="seg-free"/>Free<b>{formatBytes(disk.free)}</b></li>
          </ul></> : <Empty icon={HardDrive} title="Capacity unavailable"/>}
      </Card>
      <Card title="Current location" eyebrow="STORAGE FOLDER" icon={Database} description="Files, Trash and temporary Drop Room data live here.">
        {!s ? <Skeleton lines={2}/> : <>
          <code className="sa-path">{s.storage.currentPath}</code>
          {s.storage.changePending && !move && <Notice tone="warn" title="Restart required">A different storage location is saved. Restart dumpbox to use it.</Notice>}
          <dl className="sa-facts"><div><dt>Drive free</dt><dd>{s.health.freePercent != null ? `${s.health.freePercent}%` : '—'}</dd></div><div><dt>Running upload limit</dt><dd>{s.features.runningUploadMaxGb} GB</dd></div></dl>
        </>}
      </Card>
    </div>

    <QuotaCard/>
    <Card title="Network sharing" eyebrow="SMB" icon={Wifi} description="Open your files from other computers, tablets and phones on your network."
      actions={<Button onClick={() => goto('sharing')}>Open Network sharing</Button>}>
      {!s ? <Skeleton lines={1}/> : <div className="sa-row is-plain"><div className="sa-row-main"><b>SMB file sharing</b><span className="sa-muted">{s.smb?.enabled ? `Share “${s.smb?.shareName || 'dumpbox'}” is on.` : 'Off. Nothing is exposed on the network.'}</span></div><Pill tone={s.smb?.enabled ? 'ok' : 'off'}>{s.smb?.enabled ? 'On' : 'Off'}</Pill></div>}
    </Card>
    </>}

    {tab === 'policy' && <Card title="Limits and Trash" eyebrow="POLICY" icon={ArrowDownToLine} description="Applies to account uploads, public upload links and WebDAV transfers.">
      {!s ? <Skeleton lines={2}/> : <div className="sa-grid-2 is-tight">
        <div className="sa-setting">
          <Field label="Maximum size per file (GB)" hint={s.features.uploadLimitPending ? 'Saved. Restart the server to apply it.' : 'Changes need a server restart.'} error={!uploadOk ? 'Between 1 and 1,024 GB.' : ''}><input type="number" min="1" max="1024" value={uploadMax} onChange={event => setUploadMax(event.target.value)}/></Field>
          <div className="sa-actions"><Button variant="primary" disabled={working || !uploadOk || Number(uploadMax) === Number(s.features.uploadMaxGb)} onClick={() => updateFeatures({ uploadMaxGb: Number(uploadMax) }, 'Upload limit saved. Restart to apply.')}>Save limit</Button>
            {s.features.uploadLimitPending && s.restartAvailable && <Button icon={RefreshCw} onClick={() => setDialog({ confirm: restartConfirm({ guard, push }) })}>Restart to apply</Button>}</div>
        </div>
        <div className="sa-setting">
          <Field label="Empty Trash after (days)" hint="0 = off: deleted files stay in Trash until you empty it manually. When set, files whose Deleted date is older than this are permanently removed on the next automatic maintenance run." error={!retentionOk ? 'Whole number from 0 to 3,650.' : ''}><input type="number" min="0" max="3650" value={retention} onChange={event => setRetention(event.target.value)}/></Field>
          <div className="sa-actions"><Button variant="primary" disabled={working || !retentionOk || Number(retention) === Number(s.features.trashRetentionDays)}
            onClick={() => Number(retention) === 0 ? setDialog({ confirm: { title: 'Turn off automatic Trash cleanup?', tone: 'warn', confirmLabel: 'Turn off cleanup', body: 'Deleted files will stay in Trash and keep using disk space until someone empties it manually.', onConfirm: () => updateFeatures({ trashRetentionDays: 0 }, 'Automatic Trash cleanup is off') } })
              : updateFeatures({ trashRetentionDays: Number(retention) }, 'Trash retention saved')}>Save retention</Button></div>
        </div>
      </div>}
    </Card>}

    {tab === 'move' && <>
      <MoveStorageCard s={s} move={move} running={running} working={working} setDialog={setDialog} guard={guard} push={push} reloadCore={reloadCore}/>
      <BackupCard working={working} guard={guard} setDialog={setDialog} push={push}/>
      <details className="sa-details is-advanced">
        <summary>Legacy storage migration (advanced)</summary>
        <div className="sa-advanced-body"><MigrationCard working={working} guard={guard} setDialog={setDialog}/></div>
      </details>
    </>}
  </div>;
}

/* ---------- Network sharing (SMB) gets its own page: status first, then the full manager ---------- */
function SharingPage({ s, working, guard, setDialog, push, reloadCore, goto, showOnboarding, onSkipOnboarding, updateFeatures }) {
  const smb = s?.smb || {};
  const enabled = Boolean(smb.enabled);
  const hosts = smb.addressHints || [];
  const users = smb.users?.configured?.length ?? 0;
  const folders = smb.sharedFolders?.length ?? 0;
  const loading = !s;
  return <div className="sa-page">
    <PageHead title="Network sharing" description="Open your files from other computers, tablets and phones on your network."
      actions={<Pill tone={loading ? 'off' : enabled ? 'ok' : 'off'}>{loading ? 'Checking…' : enabled ? 'Sharing is on' : 'Sharing is off'}</Pill>}/>
    {showOnboarding && !loading && <OnboardingBanner onSkip={onSkipOnboarding}/>}
    <div className="sa-stats">
      <Stat icon={Wifi} label="Status" loading={loading} value={enabled ? 'On' : 'Off'} note={enabled ? 'Reachable on your network' : 'Nothing is shared'}/>
      <Stat icon={FolderOpen} label="Share name" loading={loading} value={smb.shareName || 'dumpbox'} note="Shown to other computers"/>
      <Stat icon={Network} label="Addresses" loading={loading} value={hosts.length} note={hosts[0] || 'None detected yet'}/>
      <Stat icon={Users} label="SMB users" loading={loading} value={users} note={folders ? `${folders} shared folder${folders === 1 ? '' : 's'}` : 'All of each home folder'}/>
    </div>
    <div id="smb-card-anchor">
      <SmbCard s={s} working={working} guard={guard} setDialog={setDialog} push={push} reloadCore={reloadCore}/>
    </div>
    <WebdavPanel s={s} working={working} updateFeatures={updateFeatures} setDialog={setDialog}/>
    <Notice tone="info" title="LocalDrop lives in Services" action={<Button onClick={() => goto('services')}>Open Services</Button>}>LocalDrop and app sign-up are switched on from Services.</Notice>
  </div>;
}

function QuotaCard() {
  const caps = useResource('/admin/storage/capabilities');
  const cap = caps.data;
  const q = cap ? cap.projectQuota || {} : {};
  const mapped = cap ? cap.usersWithProjectIds : 0;
  const unmapped = cap ? cap.usersWithoutProjectIds : 0;
  const supportOk = q.available === true;
  const supportText = supportOk
    ? 'Detected — ' + q.filesystem + ' with project quotas mounted.'
    : 'Not active on this filesystem' + (q.filesystem ? ' (' + q.filesystem + ')' : '') + '.';
  const idText = (q.available == null)
    ? null
    : (supportOk
        ? mapped + ' of ' + (mapped + unmapped) + ' accounts have project IDs.'
        : 'Only meaningful once kernel quotas are active.');

  return <Card title="Account quotas" eyebrow="LIMITS" icon={Database} description="How storage limits are enforced for accounts.">
    {caps.loading && !cap ? <Skeleton lines={3}/> : caps.error ? <ErrorState error={caps.error} onRetry={caps.reload}/> : <>
      <ul className="sa-checks">
        <li className="sa-check"><span className="sa-check-dot is-off" aria-hidden="true">–</span>
          <b>Account limits</b><span className="sa-muted">Enforced by dumpbox itself (reservation-based accounting), for every account.</span></li>
        <li className="sa-check"><span className={cx('sa-check-dot', supportOk ? 'is-ok' : 'is-off')} aria-hidden="true">{supportOk ? <Check size={13}/> : '–'}</span>
          <b>Kernel project-quota support</b><span className="sa-muted">{supportText}</span></li>
        {idText && <li className="sa-check"><span className="sa-check-dot is-off" aria-hidden="true">–</span>
          <b>Project ID assignments</b><span className="sa-muted">{idText}</span></li>}
        <li className="sa-check"><span className="sa-check-dot is-off" aria-hidden="true">–</span>
          <b>Kernel quota enforcement</b><span className="sa-muted">Not configured or verified on this host. Detecting support or recording project IDs is not proof of kernel enforcement.</span></li>
      </ul>
      <p className="sa-muted sa-fine">Kernel quotas are a host-level feature: dumpbox detects support but never activates or enables it from this screen.</p>
    </>}
  </Card>;
}

function MoveStorageCard({ s, move, running, working, setDialog, guard, push, reloadCore }) {
  const volumes = s?.volumes || [];
  const [selected, setSelected] = useState('');
  const currentPath = s?.storage?.currentPath || '';
  const currentVolume = [...volumes].filter(volume => volume.path === '/' ? currentPath.startsWith('/') : currentPath === volume.path || currentPath.startsWith(`${volume.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
  const target = selected && selected !== currentVolume?.path ? selected : '';
  const history = (s?.storageMoveHistory || []).slice(0, 4);
  const start = () => setDialog({ confirm: {
    title: 'Move storage to this drive?', tone: 'warn', confirmLabel: 'Start move', eyebrow: 'LONG-RUNNING TASK',
    body: <>dumpbox will pause new file changes, copy your files and room data to <code>{target}/dumpbox</code>, then ask for a restart. The old folder is kept as a fallback.</>,
    onConfirm: () => guard(async () => { await api('/admin/storage/move', { method: 'POST', json: { mountPath: target } }); await reloadCore(); }, 'Storage move started'),
  } });
  return <Card title="Move storage" eyebrow="DRIVES" icon={FolderCog} description="Copy dumpbox data into a folder named “dumpbox” on another drive.">
    {!s ? <Skeleton/> : <>
      {move && <div className={cx('sa-move', move.state === 'failed' && 'is-bad')}>
        <div className="sa-move-top"><b>{running ? 'Moving your files' : move.state === 'ready-to-restart' ? 'Copy complete' : 'Move could not finish'}</b><Pill tone={running ? 'info' : move.state === 'ready-to-restart' ? 'ok' : 'bad'}>{running ? `${move.progress ?? 0}%` : move.state === 'ready-to-restart' ? 'Ready' : 'Failed'}</Pill></div>
        {running && <><Progress value={move.progress || 2} label="Storage move progress"/><p className="sa-muted">{formatBytes(move.copiedBytes)} of {formatBytes(move.totalBytes)} copied. File changes are paused until it finishes — keep this page open.</p></>}
        {move.state === 'ready-to-restart' && <><p className="sa-muted">The copy is ready at <code>{move.destination}</code>. Restart to start using it; the old folder stays in place.</p>
          {s.restartAvailable ? <Button variant="primary" icon={RefreshCw} onClick={() => setDialog({ confirm: restartConfirm({ guard, push }) })}>Restart to finish</Button> : <Notice tone="info">Restart dumpbox from its service manager to finish.</Notice>}</>}
        {move.state === 'failed' && <p className="sa-muted">{move.error || 'The move stopped unexpectedly.'}</p>}
      </div>}
      {!running && move?.state !== 'ready-to-restart' && <>
        <div className="sa-volumes" role="radiogroup" aria-label="Destination drive">{volumes.map(volume => {
          const isCurrent = volume.path === currentVolume?.path;
          return <label key={volume.path} className={cx('sa-volume', target === volume.path && 'is-selected', isCurrent && 'is-current')}>
            <input type="radio" name="sa-drive" value={volume.path} checked={target === volume.path} disabled={isCurrent} onChange={() => setSelected(volume.path)}/>
            <span className="sa-volume-icon"><HardDrive size={17}/></span>
            <span className="sa-volume-copy"><b>{volume.path === '/' ? 'Main drive' : volume.path}</b><small>{isCurrent ? 'Current dumpbox drive' : `${formatBytes(volume.freeBytes)} free · ${formatBytes(volume.totalBytes)} total`}</small></span>
            {isCurrent ? <Pill tone="info" dot={false}>In use</Pill> : target === volume.path && <Check size={16} className="sa-volume-check"/>}
          </label>;
        })}</div>
        {!volumes.length && <Empty icon={HardDrive} title="No other drives detected">Mounted drives show up here automatically.</Empty>}
        {!s.restartAvailable && <Notice tone="info">This installation cannot restart itself, so moving storage is unavailable. You can still review drives.</Notice>}
        <div className="sa-actions is-end"><Button variant="primary" icon={ArrowDownToLine} disabled={working || !target || !s.restartAvailable} onClick={start}>Move storage here</Button></div>
      </>}
      {history.length > 0 && <details className="sa-details"><summary>Move history</summary><ul className="sa-list is-compact">{history.map(item => <li className="sa-row" key={item.id}>
        <div className="sa-row-main"><b className="sa-ellipsis">{item.destination}</b><span className="sa-muted">{formatDate(item.updatedAt)}{item.error ? ` · ${item.error}` : ''}</span></div>
        <Pill tone={item.state === 'failed' ? 'bad' : ['ready-to-restart', 'complete', 'completed'].includes(item.state) ? 'ok' : 'off'}>{item.state}</Pill></li>)}</ul></details>}
    </>}
  </Card>;
}

const API_ERROR_MESSAGES = {
  CONFIRMATION_REQUIRED: 'Please confirm this action first.',
  ALREADY_EXISTS: 'The migration is already running.',
  LOW_SPACE: 'Not enough free disk space for the next copy batch.',
  PROJECT_IDS_EXHAUSTED: 'No project IDs are available.',
  SERVER_UNAVAILABLE: 'The server could not be reached.'
};

/* Sanitize an error for display: never leak filesystem paths, credentials or stacks. */
function friendlyError(error) {
  const raw = error && error.message ? error.message : String(error || 'An unexpected error occurred.');
  const code = error && error.code;
  const base = code && API_ERROR_MESSAGES[code] ? API_ERROR_MESSAGES[code] : raw;
  return base
    .replace(/\b(?:[A-Za-z]:)?(?:[\\/][A-Za-z0-9_.@+-]+)+/g, '[path redacted]')
    .replace(/\n.*/s, '')
    .slice(0, 300);
}

function MigrationCard({ working, guard, setDialog }) {
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const [submitting, setSubmitting] = useState(false);
  const load = useCallback(async () => {
    setState(s => ({ ...s, loading: true }));
    try {
      const data = await api('/admin/storage/migration/history');
      setState({ data, loading: false, error: null });
    } catch (error) {
      setState(s => ({ ...s, loading: false, error: friendlyError(error) }));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const latest = state.data?.latest || null;
  const history = state.data?.history || [];
  const counts = latest?.counts || {};
  const stage = latest?.state || null;
  const terminal = !stage || ['done', 'rolled_back', 'failed'].includes(stage);
  const progressPct = latest && latest.total > 0 ? Math.round((latest.progress / latest.total) * 100) : 0;

  const stageInfo = {
    copying: { tone: 'info', label: 'Preparing copies' },
    low_space: { tone: 'warn', label: 'Paused — low disk space' },
    verifying: { tone: 'info', label: 'Verifying staged files' },
    cutover_ready: { tone: 'info', label: 'Ready to switch' },
    cutover: { tone: 'info', label: 'Switching storage layout…' },
    done: { tone: 'ok', label: 'Complete' },
    rolled_back: { tone: 'off', label: 'Rolled back' },
    failed: { tone: 'bad', label: 'Failed' },
  }[stage] || { tone: 'off', label: stage || 'No migration yet' };

  const act = (route, body, message) => guard(async () => {
    setSubmitting(true);
    try {
      await api(route, { method: 'POST', json: body });
      await load();
    } finally {
      setSubmitting(false);
    }
  }, message);

  const busy = working || submitting;

  const confirmAction = (title, body, route, message, label) => setDialog({ confirm: {
    title, tone: 'warn', confirmLabel: label, eyebrow: 'STORAGE MIGRATION',
    body, onConfirm: () => act(route, { confirm: true }, message),
  } });

  return <Card title="Storage migration" eyebrow="LEGACY DATA" icon={FolderCog} description="Optional: convert older flat storage into per-account folders. Only run this if your server predates the account folders format.">
    {state.loading ? <Skeleton lines={3}/> : state.error ? <ErrorState error={state.error} onRetry={load}/> : <>
      <div className="sa-move">
        <div className="sa-move-top"><b>{stage ? `Latest operation: ${stageInfo.label}` : 'No migration has been run here yet'}</b><Pill tone={stageInfo.tone}>{stageInfo.label}</Pill></div>
        {latest && <>
          {['copying', 'low_space'].includes(stage) && <>
            <Progress value={Math.max(progressPct, 2)} label={`${formatBytes(latest.progress)} of ${formatBytes(latest.total)} prepared`}/>
            <p className="sa-muted">Copies are staged without touching your live files. You can continue here any time; work resumes from where it stopped.</p>
          </>}
          {stage === 'verifying' && <p className="sa-muted">Every staged file is being checked against its recorded checksum before anything is switched.</p>}
          {stage === 'cutover_ready' && <Notice tone="info" title="Ready to switch">All files are verified. Switching publishes the new per-account layout; the old flat files are preserved until you confirm a rollback.</Notice>}
          {stage === 'done' && <Notice tone="ok" title="Migration complete">Storage now uses per-account folders. The previous flat copies are still preserved on disk for reversibility.</Notice>}
          {stage === 'rolled_back' && <Notice tone="warn" title="Rolled back">The storage layout was restored to the previous format.</Notice>}
          {stage === 'failed' && <Notice tone="bad" title="Migration could not complete">{latest.error ? friendlyError(latest.error) : 'An unexpected error stopped the operation.'}</Notice>}
          {stage === 'low_space' && <Notice tone="warn" title="Low disk space">Free space ran out while preparing. Free up space or reduce the copy batch, then continue.</Notice>}
          <dl className="sa-facts">
            <div><dt>Files to move</dt><dd>{counts.files ?? 0}</dd></div>
            <div><dt>Staged bytes</dt><dd>{formatBytes(counts.bytes ?? 0)}</dd></div>
            {counts.orphans ? <div><dt>Unknown files</dt><dd>{counts.orphans}</dd></div> : null}
            {counts.emptyDirs ? <div><dt>Empty folders</dt><dd>{counts.emptyDirs}</dd></div> : null}
            <div><dt>Last updated</dt><dd>{latest.updatedAt ? formatDate(latest.updatedAt) : '—'}</dd></div>
          </dl>
        </>}
      </div>
      <div className="sa-actions" aria-busy={busy ? 'true' : undefined}>
        {terminal && <Button icon={Play} disabled={busy} onClick={() => act('/admin/storage/migration/inventory', {}, 'Inventory started')}>Start inventory</Button>}
        {['copying', 'low_space'].includes(stage) && <Button icon={Play} disabled={busy} onClick={() => act('/admin/storage/migration/copy', {}, 'Copy batch started')}>Run next batch</Button>}
        {stage === 'verifying' && <Button icon={RefreshCw} disabled={busy} onClick={() => act('/admin/storage/migration/verify', {}, 'Verification started')}>Verify staged files</Button>}
        {stage === 'cutover_ready' && <>
          <Button icon={Check} disabled={busy} onClick={() => act('/admin/storage/migration/verify', {}, 'Verification started')}>Verify again</Button>
          <Button variant="primary" icon={ArrowDownToLine} disabled={busy} onClick={() => confirmAction(
            'Switch storage to per-account folders?', <>The verified copies will become your live file layout. The old flat files are kept on disk, and you can roll back from this screen afterwards. This does not delete anything.</>,
            '/admin/storage/migration/cutover', 'Cutover complete', 'Switch storage now')}>Switch storage</Button>
        </>}
        {['done', 'cutover_ready'].includes(stage) && <Button icon={RotateCcw} disabled={busy} onClick={() => confirmAction(
          'Roll back the storage migration?', <>The previous flat layout will be restored and the new per-account copies will be removed. Files are not deleted.</>,
          '/admin/storage/migration/rollback', 'Rollback complete', 'Roll back storage')}>Roll back</Button>}
        <Button icon={RefreshCw} disabled={busy} onClick={load}>Refresh</Button>
        {submitting && <span className="sa-muted">Working…</span>}
      </div>
      {history.length > 0 && <details className="sa-details"><summary>Migration history</summary><ul className="sa-list is-compact">{history.map(item => {
        const tone = { done: 'ok', rolled_back: 'off', failed: 'bad' }[item.state] || 'info';
        return <li className="sa-row" key={item.id}>
          <div className="sa-row-main"><b className="sa-ellipsis">{item.id}</b><span className="sa-muted">{formatDate(item.updatedAt)}{item.error ? ` · ${friendlyError(item.error)}` : ''}</span></div>
          <Pill tone={tone}>{item.state}</Pill></li>;
      })}</ul></details>}
    </>}
  </Card>;
}

/* Copy-friendly connection targets for the platforms dumpbox supports. */
const SMB_PLATFORMS = [
  { id: 'ipad', label: 'iPad / iPhone', hint: 'Files → ••• → Connect to Server, then "Registered User".', url: (host, share) => `smb://${host}/${share}` },
  { id: 'macos', label: 'macOS', hint: 'Finder → Go → Connect to Server.', url: (host, share) => `smb://${host}/${share}` },
  { id: 'windows', label: 'Windows', hint: 'File Explorer address bar, then sign in with the SMB account.', url: (host, share) => `\\\\${host}\\${share}` },
  { id: 'linux', label: 'Linux', hint: 'File manager → “Connect to server”, or mount -t cifs.', url: (host, share) => `smb://${host}/${share}` },
];

function SmbConnect({ hosts, shareName, onCopy }) {
  const primary = hosts[0] || null;
  return <div className="sa-connect">
    {!primary && <p className="sa-muted sa-fine">No network address was detected on this host. Add a trusted interface below, or copy a share path from the configuration preview.</p>}
    {SMB_PLATFORMS.map(platform => {
      const target = primary ? platform.url(primary, shareName) : '';
      return <div className="sa-connect-row" key={platform.id}>
        <div className="sa-row-main">
          <b>{platform.label}</b>
          {target ? <code>{target}</code> : null}
          <span className="sa-muted">{platform.hint}</span>
        </div>
        <Button icon={Copy} disabled={!target} onClick={() => onCopy(target)}>Copy</Button>
      </div>;
    })}
    {hosts.length > 1 && <p className="sa-muted sa-fine">Other addresses: {hosts.slice(1).join(', ')}. Use the one your device can reach (LAN or Tailscale).</p>}
  </div>;
}

function SmbHealth({ health, busy, onRun }) {
  return <div className="sa-setting">
    <div className="sa-actions" style={{ justifyContent: 'space-between' }}>
      <div className="sa-row-main">
        <b>Health check</b>
        <span className="sa-muted">{health ? `Last run ${new Date(health.checkedAt).toLocaleString()} — ${health.ok ? 'no blocking problem found' : 'problems found'}` : 'Not run in this session yet.'}</span>
      </div>
      <Button icon={Activity} busy={busy} onClick={onRun}>{health ? 'Run again' : 'Run health check'}</Button>
    </div>
    {health?.checks?.length > 0 && <ul className="sa-checks" style={{ marginTop: 12 }}>
      {health.checks.map(check => <li className="sa-check" key={check.id}>
        <span className={cx('sa-check-dot', check.status === 'ok' && 'is-ok', (check.status === 'warn' || check.status === 'fail') && 'is-warn')}>{check.status === 'ok' ? <Check size={13}/> : check.status === 'warn' || check.status === 'fail' ? <XCircle size={13}/> : <Activity size={13}/>}</span>
        <b>{check.label}</b>
        <span className="sa-muted">{check.detail}</span>
      </li>)}
    </ul>}
  </div>;
}

/**
 * Folder tree over the administrator's real storage tree. Folders are loaded
 * one level at a time from the server; selection is saved as extra SMB shares.
 */
export function SmbFolderTree({ owner, value, onChange, disabled }) {
  const [nodes, setNodes] = useState({});
  const [expanded, setExpanded] = useState([]);
  const [loading, setLoading] = useState({});
  const [error, setError] = useState('');
  const [users, setUsers] = useState([]);
  const selected = Array.isArray(value) ? value : [];

  const load = useCallback(async path => {
    setLoading(state => ({ ...state, [path]: true }));
    try {
      const data = await api('/admin/smb/folders' + (path ? `?path=${encodeURIComponent(path)}` : ''));
      setNodes(state => ({ ...state, [path]: data.tree }));
      setUsers(data.tree.users || []);
      setError('');
      return data.tree;
    } catch (err) {
      setError(err.message || 'Could not read the storage tree.');
      return null;
    } finally {
      setLoading(state => ({ ...state, [path]: false }));
    }
  }, []);

  useEffect(() => { load(''); }, [load]);

  const toggle = async path => {
    if (expanded.includes(path)) { setExpanded(current => current.filter(item => item !== path)); return; }
    setExpanded(current => [...current, path]);
    if (!nodes[path]) await load(path);
  };

  const refresh = async () => {
    await Promise.all(expanded.map(path => load(path)));
    await load('');
  };

  const isSelected = path => selected.some(entry => entry.path === path);
  const toggleSelect = (entry, tree) => {
    if (isSelected(entry.path)) { onChange(selected.filter(item => item.path !== entry.path)); return; }
    onChange([...selected, { path: entry.path, readOnly: true, shareName: entry.shareName || entry.previewShareName }]);
    if (tree?.notes?.length) setError(tree.notes.join(' '));
  };
  const setReadOnly = (path, readOnly) => onChange(selected.map(entry => entry.path === path ? { ...entry, readOnly } : entry));
  const shareNameFor = path => (selected.find(entry => entry.path === path)?.shareName) || '';
  const userList = users.length ? users.join(', ') : 'no SMB accounts yet';

  const renderLevel = (path, depth) => {
    const tree = nodes[path];
    if (!tree) return null;
    return <>
      {tree.entries.map(entry => {
        const open = expanded.includes(entry.path);
        const chosen = isSelected(entry.path);
        const hasChildren = true;
        return <React.Fragment key={entry.path}>
          <div className={cx('sa-tree-row', chosen && 'is-shared')} style={{ paddingLeft: 8 + depth * 18 }}>
            <button type="button" className="sa-tree-toggle" aria-label={`${open ? 'Collapse' : 'Expand'} ${entry.name}`} aria-expanded={open} disabled={!hasChildren} onClick={() => toggle(entry.path)}>
              <ChevronRight size={15} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .12s' }}/>
            </button>
            <label className="sa-tree-pick">
              <input type="checkbox" checked={chosen} disabled={disabled} onChange={() => toggleSelect(entry, tree)}/>
              <FolderOpen size={15}/>
              <span className="sa-tree-name" title={entry.path}>{entry.name}</span>
            </label>
            {chosen && <span className="sa-tree-meta">share: {shareNameFor(entry.path)}</span>}
            {!chosen && entry.shared && <Pill tone="ok">shared</Pill>}
          </div>
          {open && (loading[entry.path]
            ? <p className="sa-muted sa-fine" style={{ paddingLeft: 26 + depth * 18 }}>Loading…</p>
            : renderLevel(entry.path, depth + 1))}
        </React.Fragment>;
      })}
      {tree.entries.length === 0 && <p className="sa-muted sa-fine" style={{ paddingLeft: 26 + depth * 18 }}>No folders here yet.</p>}
    </>;
  };

  return <div className="sa-setting">
    <div className="sa-subhead">Shared folders</div>
    <p className="sa-muted sa-fine">
      {owner ? <>Every SMB account already reaches its own storage root. Choose extra folders from <b>{owner}</b>’s storage to publish as additional shares.</> : 'An administrator account is required to publish extra folders.'}
      {users.length > 0 && <> Extra folders are visible to {userList}.</>}
    </p>
    <div className="sa-tree" role="tree" aria-label="dumpbox storage folders">
      <div className="sa-tree-row is-root">
        <span className="sa-tree-toggle" aria-hidden="true"><ChevronRight size={15} style={{ opacity: .35 }}/></span>
        <label className="sa-tree-pick">
          <input type="checkbox" checked readOnly disabled aria-label="Entire storage is always shared"/>
          <FolderCog size={15}/>
          <span className="sa-tree-name">{nodes['']?.root?.label || 'Entire storage (own account)'}</span>
        </label>
        <span className="sa-tree-meta">always shared as {nodes['']?.root?.shareName || 'the account share'}</span>
      </div>
      {error && <p className="sa-muted sa-fine">{error} <button type="button" className="sa-linkbtn" onClick={refresh}>Retry</button></p>}
      {!nodes[''] && !error && <p className="sa-muted sa-fine">Loading storage tree…</p>}
      {renderLevel('', 0)}
    </div>
    <div className="sa-actions" style={{ marginTop: 10 }}>
      <Button icon={RefreshCw} onClick={refresh} disabled={loading['']}>Refresh tree</Button>
    </div>
    {selected.length > 0 && <ul className="sa-list" style={{ marginTop: 8 }}>
      {selected.map(entry => <li className="sa-row" key={entry.path}>
        <div className="sa-row-main">
          <b>{entry.path}</b>
          <span className="sa-muted"><code>{entry.shareName || shareNameFor(entry.path)}</code> · {entry.readOnly ? `read-only for ${userList}` : `read/write for ${userList}`}</span>
        </div>
        <label className="sa-check-hint" style={{ display: 'flex', alignItems: 'center', gap: 6, margin: 0 }}>
          <input type="checkbox" checked={!entry.readOnly} onChange={event => setReadOnly(entry.path, !event.target.checked)}/> Allow changes
        </label>
        <button type="button" className="sa-iconbtn is-danger" aria-label={`Stop sharing ${entry.path}`} onClick={() => onChange(selected.filter(item => item.path !== entry.path))}><Trash2 size={16}/></button>
      </li>)}
    </ul>}
  </div>;
}

/* Fills in the parts of the host-plan reply the card reads without guarding, so an older or partial
   server response renders as "unknown" instead of crashing the whole Settings window. */
export function normalizeEnablePlan(r) {
  if (!r || typeof r !== 'object') return null;
  const d = r.detect || {};
  return {
    ...r,
    bind: { ok: true, ...(r.bind || {}) },
    plan: { ...(r.plan || {}), steps: Array.isArray(r.plan?.steps) ? r.plan.steps : [] },
    detect: {
      ...d,
      smbSoftware: d.smbSoftware || {},
      elevation: { ...(d.elevation || {}), methods: Array.isArray(d.elevation?.methods) ? d.elevation.methods : [] },
      config: d.config || {},
      service: d.service || {},
      networks: d.networks || undefined,
      accounts: Array.isArray(d.accounts) ? d.accounts : [],
    },
  };
}

function SmbCard({ s, working, guard, setDialog, push, reloadCore }) {
  const smb = s?.smb || EMPTY_SMB;
  const [enabled, setEnabled] = useState(Boolean(smb.enabled));
  const [interfaces, setInterfaces] = useState((smb.interfaces || []).join(', '));
  const [shareName, setShareName] = useState(smb.shareName || 'dumpbox');
  const [description, setDescription] = useState(smb.description || '');
  const [sharedFolders, setSharedFolders] = useState(smb.sharedFolders || []);
  const [folderError, setFolderError] = useState('');
  const [health, setHealth] = useState(smb.health || null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [serviceBusy, setServiceBusy] = useState('');
  const [serviceErr, setServiceErr] = useState('');
  const [user, setUser] = useState({ username: '', password: '', confirm: '' });
  const [userTouched, setUserTouched] = useState(false);
  const [enablePlan, setEnablePlan] = useState(null);
  const [enableErr, setEnableErr] = useState('');
  const [enableBusy, setEnableBusy] = useState(false);
  const [lastEnableSummary, setLastEnableSummary] = useState(null);
  const [sudoMethod, setSudoMethod] = useState('pkexec');
  const [installDeps, setInstallDeps] = useState(true);
  useEffect(() => {
    setEnabled(Boolean(smb.enabled));
    setInterfaces((smb.interfaces || []).join(', '));
    setShareName(smb.shareName || 'dumpbox');
    setDescription(smb.description || '');
    setSharedFolders(smb.sharedFolders || []);
    if (smb.health) setHealth(smb.health);
  }, [smb]);
  const loadEnablePlan = () => {
    api('/admin/smb/enable-plan').then(r => { setEnablePlan(normalizeEnablePlan(r)); setEnableErr(''); }).catch(err => {
      if (err instanceof ApiError && err.status === 404) {
        setEnableErr('This server is running an older build without SMB host management — restart the dumpbox server to pick up the update.');
      } else if (err instanceof ApiError && err.status === 409) {
        setEnableErr(err.message);
      } else {
        setEnableErr('Could not probe the SMB host state.');
      }
    });
  };
  useEffect(() => { if (enabled && smb.host?.status !== 'unsupported-host') loadEnablePlan(); }, [enabled]);
  const saveConfig = () => guard(async () => {
    setFolderError('');
    try {
      await api('/admin/smb/config', { method: 'PUT', json: {
        enabled,
        interfaces: interfaces.split(',').map(x => x.trim()).filter(Boolean),
        shareName,
        description: description.trim() || null,
        sharedFolders: sharedFolders.map(entry => ({ path: entry.path, readOnly: entry.readOnly })),
      } });
    } catch (error) {
      setFolderError(error.message || 'Could not save the SMB configuration.');
      throw error;
    }
    await reloadCore();
  }, 'SMB settings saved').catch(() => {});
  const runHealth = async () => {
    setHealthBusy(true);
    try { const data = await api('/admin/smb/health'); setHealth(data.health); }
    catch (error) { setFolderError(error.message || 'Could not run the health check.'); }
    finally { setHealthBusy(false); }
  };
  const copyText = text => {
    try {
      navigator.clipboard?.writeText(text);
      push?.(`Copied ${text}`);
    } catch { push?.('Could not copy to the clipboard', 'error'); }
  };
  const serviceRequest = async action => {
    setServiceErr('');
    setServiceBusy(action);
    try {
      const needsConfirm = action !== 'reload';
      await api('/admin/smb/service', { method: 'POST', json: { action, sudoMethod, confirm: needsConfirm } });
      push?.(`Samba ${action === 'reload' ? 'reloaded' : action === 'start' ? 'started' : 'restarted'}`);
      await reloadCore();
      loadEnablePlan();
    } catch (error) {
      setServiceErr(error.message || `Could not ${action} the Samba service.`);
    } finally {
      setServiceBusy('');
    }
  };
  const runService = action => {
    if (action === 'start' || action === 'reload') return serviceRequest(action);
    const done = () => serviceRequest(action);
    if (setDialog) {
      setDialog({ confirm: {
        title: `Restart SMB sharing?`,
        eyebrow: 'BRIEFLY DISCONNECTS CLIENTS',
        tone: 'warn',
        confirmLabel: 'Restart Samba',
        body: 'Connected SMB clients are disconnected for a moment. Uploads in progress may need to be retried.',
        onConfirm: done,
      } });
    } else {
      done();
    }
  };
  const usernameOk = user.username.trim().length > 0;
  const passwordOk = user.password.length >= 8;
  const confirmOk = user.confirm === user.password;
  const userOk = usernameOk && passwordOk && confirmOk;
  const addUser = () => guard(async () => {
    setUserTouched(true);
    if (!userOk) return;
    await api('/admin/smb/users', { method: 'PUT', json: { username: user.username.trim(), password: user.password } });
    setUser({ username: '', password: '', confirm: '' });
    setUserTouched(false);
    await reloadCore();
  }, 'SMB user added').catch(() => {});
  const removeUser = username => guard(async () => {
    await api('/admin/smb/users/' + encodeURIComponent(username), { method: 'DELETE' });
    await reloadCore();
  }, 'SMB user removed').catch(() => {});
  const [pwForms, setPwForms] = useState({});
  const updatePwForm = (username, key, value) => setPwForms(prev => ({ ...prev, [username]: { ...prev[username], [key]: value, error: '' } }));
  const togglePwShow = (username, key) => setPwForms(prev => ({ ...prev, [username]: { ...prev[username], [key]: !prev[username]?.[key] } }));
  const togglePwForm = username => setPwForms(prev => ({ ...prev, [username]: { open: !prev[username]?.open, pw: '', cf: '', showPw: false, showCf: false, error: '' } }));
  const changePassword = username => guard(async () => {
    const f = pwForms[username] || {};
    if (!f.pw || f.pw.length < 8 || f.pw !== f.cf) {
      setPwForms(prev => ({ ...prev, [username]: { ...prev[username], error: 'The new password must be at least 8 characters and match the confirmation.' } }));
      return;
    }
    try {
      await api('/admin/smb/users/' + encodeURIComponent(username) + '/password', { method: 'POST', json: { password: f.pw } });
    } catch (error) {
      setPwForms(prev => ({ ...prev, [username]: { ...prev[username], busy: false, error: error.message || 'Could not change the SMB password.' } }));
      return;
    }
    push?.(`SMB password updated for ${username}`);
    setPwForms(prev => ({ ...prev, [username]: { open: false, pw: '', cf: '', showPw: false, showCf: false, busy: false, error: '' } }));
    await reloadCore();
  }, 'SMB password changed').catch(() => {});
  const runEnable = () => {
    setEnableBusy(true);
    setEnableErr('');
    api('/admin/smb/enable', { method: 'POST', json: { sudoMethod, installDeps } })
      .then(async result => {
        const steps = Array.isArray(result?.out?.steps) ? result.out.steps.slice() : [];
        if (result?.packagesInstalled && !steps.includes('install-deps')) steps.unshift('install-deps');
        setLastEnableSummary({ at: new Date().toISOString(), steps, packagesInstalled: Boolean(result?.packagesInstalled) });
        await reloadCore(); await loadEnablePlan();
      })
      .catch(err => setEnableErr(err.message || 'Enabling SMB on the host failed.'))
      .finally(() => setEnableBusy(false));
  };
  const runDisable = () => guard(async () => {
    setEnableBusy(true);
    try { await api('/admin/smb/disable', { method: 'POST', json: { confirm: true } }); await reloadCore(); await loadEnablePlan(); }
    catch (err) { setEnableErr(err.message || 'Disabling SMB host changes failed.'); }
    finally { setEnableBusy(false); }
  }, 'Disabling SMB host changes');
  const [provPws, setProvPws] = useState({});
  const acctByUsername = new Map((enablePlan?.detect?.accounts || []).map(a => [a.username, a]));
  const passdbNames = enablePlan?.detect?.passdb?.available;
  const needsProvision = username => {
    const a = acctByUsername.get(username);
    if (!a || !a.exists || a.uid === 0) return false;
    if (!Array.isArray(passdbNames)) return false; // not probed yet — do not guess
    return !passdbNames.includes(a.unixUsername || a.username);
  };
  const provUsers = (smb.users?.configured || []).filter(u => needsProvision(u.username)).map(u => u.username);
  const provAllOk = provUsers.length > 0 && provUsers.every(u => {
    const v = provPws[u];
    return v && v.pw.length >= 8 && v.pw === v.cf;
  });
  const runProvision = () => guard(async () => {
    setEnableBusy(true);
    try {
      const passwords = {};
      provUsers.forEach(u => { passwords[u] = provPws[u].pw; });
      await api('/admin/smb/provision', { method: 'POST', json: { passwords } });
      await loadEnablePlan();
      await reloadCore();
    } catch (err) {
      setEnableErr(err.message || 'Could not provision the host SMB accounts.');
    } finally {
      setEnableBusy(false);
    }
  }, 'SMB host accounts provisioned');
  const hosts = smb.addressHints || [];
  const hostUnsupported = smb.host?.status === 'unsupported-host';
  const smbStatus = enablePlan?.status || null;
  const unrelatedShares = enablePlan?.detect?.config?.unrelatedShares || [];
  const isOperational = smbStatus
    ? (smbStatus.code === 'operational' || smbStatus.code === 'operational-external')
    : (enablePlan?.enableState?.stage === 'applied');
  const hostActive = isOperational;
  const hostAccountsStep = enablePlan?.plan?.steps?.find(step => step.id === 'host-accounts');
  const bindOk = enablePlan?.bind?.ok !== false;
  const netSummary = enablePlan?.detect?.networks;
  const statusLabel = !enabled ? 'Disabled'
    : hostActive ? (smbStatus?.label || 'Enabled')
    : (enablePlan === null ? 'Checking…' : (smbStatus?.label || 'Needs setup'));
  const statusTone = !enabled ? 'off' : hostActive ? (smbStatus?.tone || 'ok') : (smbStatus?.tone || 'warn');
  const statusNote = !enabled
    ? 'Sharing is off — nothing is exposed on the network.'
    : hostActive
      ? (smbStatus?.detail || 'Sharing is on and the host configuration is applied.')
      : (smbStatus?.detail || (enablePlan?.plan?.steps?.filter(step => step.required && !step.satisfied).map(step => step.label).join('; ') || 'Host setup has not been applied yet.'));
  const pendingStep = enablePlan?.plan?.steps?.find(step => step.required && !step.satisfied);
  const busyHint = (() => {
    const d = enablePlan?.detect;
    if (d && !d.smbSoftware?.installed && installDeps && d.os?.pkgMgr === 'apt') return 'Install the Samba package';
    if (d && (!d.config?.includeLinePresent || !d.config?.dumpboxConfPresent)) return 'Write the Samba configuration';
    if (d && d.service?.active !== true) return 'Reload the Samba service';
    return 'Verify the applied configuration';
  })();

  return <Card title="SMB File Sharing" eyebrow="NETWORK ACCESS" icon={Network} description="Give other computers on your network access to the same files as the website.">
    {!s ? <Skeleton lines={3}/> : <>
      <div className="sa-feature is-smb-toggle">
        <div className="sa-feature-copy"><b>SMB File Sharing</b><span className="sa-muted">Users connect with their dumpbox username and a separate SMB password.</span></div>
        <Switch checked={enabled} onChange={setEnabled} label="SMB File Sharing"/>
      </div>

      <div className="sa-row">
        <div className="sa-row-main"><b>Status</b><span className="sa-muted">{statusNote}</span></div>
        <Pill tone={statusTone}>{statusLabel}</Pill>
      </div>

      <div className="sa-row">
        <div className="sa-row-main">
          <b>Service</b>
          <span className="sa-muted">{enabled ? 'Start or restart the host Samba service. Each action asks for OS authorization.' : 'Turn sharing on to control the Samba service.'}</span>
          {unrelatedShares.length > 0 && <span className="sa-muted">This host also serves other Samba shares ({unrelatedShares.slice(0, 3).join(', ')}). Restart would briefly interrupt them, so only Reload is available here — manage the service directly for a full restart.</span>}
          {serviceErr && <span className="sa-muted">{serviceErr}</span>}
        </div>
        <div className="sa-actions">
          <Button icon={Play} busy={serviceBusy === 'start'} disabled={!enabled || !hostActive || unrelatedShares.length > 0 || Boolean(serviceBusy)} onClick={() => runService('start')}>Start</Button>
          <Button icon={RotateCcw} busy={serviceBusy === 'restart'} disabled={!enabled || !hostActive || unrelatedShares.length > 0 || Boolean(serviceBusy)} onClick={() => runService('restart')}>Restart</Button>
          <Button icon={RefreshCw} busy={serviceBusy === 'reload'} disabled={!enabled || !hostActive || Boolean(serviceBusy)} onClick={() => runService('reload')}>Reload</Button>
        </div>
      </div>

      <div className="sa-row">
        <div className="sa-row-main">
          <b>Connection</b>
          <span className="sa-muted">{hosts[0] ? <>Share <code>{shareName}-&lt;user&gt;</code> on <code>{hosts[0]}</code>. Sign in with an SMB user below.</> : 'No network address detected yet.'}</span>
        </div>
      </div>
      {enabled && <>
        <SmbConnect hosts={hosts} shareName={`${shareName}-${smb.users?.configured?.[0]?.username || '<user>'}`} onCopy={copyText}/>
        <div className="sa-setting"><Field label="Share path on this computer" hint="The generated Samba fragment. Never edit it by hand — dumpbox writes it."><code className="sa-path">{smb.enableState?.confPath || '/etc/samba/smb.conf.d/dumpbox.conf'}</code></Field></div>
      </>}

      <SmbFolderTree owner={smb.sharedFolderOwner} value={sharedFolders} onChange={setSharedFolders} disabled={working}/>
      {folderError && <p className="sa-muted sa-fine">{folderError}</p>}

      <SmbHealth health={health} busy={healthBusy} onRun={runHealth}/>

      <details className="sa-details" open={false}>
        <summary>Advanced settings</summary>

        {enabled && <>
          <div className="sa-subhead">Host setup</div>
          {enableErr ? <p className="sa-muted">{enableErr}</p> : !enablePlan ? <p className="sa-muted">Probing host state…</p> : hostActive ? (
            <div className="sa-row">
              <div className="sa-row-main"><b>SMB is active on this computer</b><span className="sa-muted">
                {smbStatus?.code === 'operational-external'
                  ? 'The host configuration is present (deployed outside dumpbox).'
                  : `Applied ${new Date(enablePlan.enableState?.appliedAt).toLocaleString()} via ${enablePlan.enableState?.sudoMethod}.`}
                {' '}Configuration: {enablePlan.enableState?.confPath || 'unknown'}
              </span></div>
              <Pill tone="ok">Active</Pill>
              <Button busy={enableBusy} onClick={runDisable}>Disable SMB on this computer</Button>
            </div>
          ) : (
            <>
              {!bindOk && <p className="sa-muted sa-fine"><b>No trusted network configured.</b> {enablePlan.bind.error} Add your LAN range (e.g. {netSummary?.privateV4?.[0] ? `192.168.1.0/24 — this host is on ${netSummary.privateV4.join(', ')}` : '192.168.1.0/24'}) or a Tailscale range in “Trusted interfaces / networks”.</p>}
              {bindOk && enablePlan.bind.warnings?.length > 0 && <p className="sa-muted sa-fine">{enablePlan.bind.warnings.join(' ')}</p>}
              {netSummary?.privateV4?.length > 0 && <p className="sa-muted sa-fine">Private networks detected on this host: {netSummary.privateV4.join(', ')}.</p>}
              {netSummary?.tailscaleV4?.length > 0 && <p className="sa-muted sa-fine">Tailscale addresses detected: {netSummary.tailscaleV4.join(', ')}.</p>}
              <ul className="sa-list">
                {enablePlan.plan.steps.filter(step => step.required).map(step => <li key={step.id} className="sa-row">
                  <div className="sa-row-main"><b>{step.label}</b>{!step.satisfied && step.detail && <span className="sa-muted">{step.detail}</span>}</div>
                  <Pill tone={step.satisfied ? 'ok' : 'off'}>{step.satisfied ? 'Ready' : 'Pending'}</Pill>
                </li>)}
              </ul>
              {enablePlan.plan.installDepsAvailable && !enablePlan.detect.smbSoftware.installed && (
                <label className="sa-check-hint" style={{ display: 'block', margin: '6px 0' }}>
                  <input type="checkbox" checked={installDeps} onChange={e => setInstallDeps(e.target.checked)}/> Install Samba automatically (Debian/Ubuntu/Mint — apt) <span className="sa-muted sa-fine">runs only when Samba is missing</span>
                </label>
              )}
              {hostAccountsStep && !hostAccountsStep.satisfied && provUsers.length > 0 && <>
                <div className="sa-subhead">Set SMB passwords for host accounts</div>
                <p className="sa-muted sa-fine">One password per dumpbox user, separate from the dumpbox login. It is sent once to your host and never stored or shown again.</p>
                {provUsers.map(u => (
                  <div key={u} className="sa-form-two is-add-user">
                    <div className="sa-setting"><b style={{ fontSize: '0.85rem' }}>{u}</b></div>
                    <Field label={'SMB password — ' + u} hint="min 8 characters">
                      <input type="password" aria-label={'Provision SMB password ' + u} value={provPws[u]?.pw || ''} onChange={e => setProvPws({ ...provPws, [u]: { pw: e.target.value, cf: provPws[u]?.cf || '' } })}/>
                    </Field>
                    <Field label={'Confirm — ' + u} error={provPws[u]?.cf && provPws[u].cf !== provPws[u].pw ? 'Passwords do not match.' : ''}>
                      <input type="password" aria-label={'Confirm provision SMB password ' + u} value={provPws[u]?.cf || ''} onChange={e => setProvPws({ ...provPws, [u]: { pw: provPws[u]?.pw || '', cf: e.target.value } })}/>
                    </Field>
                  </div>
                ))}
                <div className="sa-actions"><Button busy={enableBusy} disabled={!provAllOk || enableBusy} onClick={runProvision}>Provision SMB host accounts</Button></div>
                {!provAllOk && <p className="sa-muted sa-fine">All SMB passwords must match their confirmation and be at least 8 characters.</p>}
              </>}
              <div className="sa-form-two">
                <div className="sa-setting">
                  <Field label="Approval method" hint="A system authorization prompt will appear — dumpbox never changes host configuration without it.">
                    <select value={sudoMethod} onChange={e => setSudoMethod(e.target.value)}>
                      {enablePlan.detect.elevation.methods.includes('pkexec') && <option value="pkexec">Graphical authorization (recommended)</option>}
                      {enablePlan.detect.elevation.methods.includes('sudo') && <option value="sudo">Terminal sudo</option>}
                      {enablePlan.detect.elevation.methods.includes('direct') && <option value="direct">Direct (running as root)</option>}
                    </select>
                  </Field>
                </div>
                <div className="sa-actions">
                  <Button variant="primary" disabled={enableBusy || !bindOk} onClick={runEnable}>Enable SMB on this computer</Button>
                </div>
              </div>
              {enableBusy && <p className="sa-muted sa-fine">Step: {busyHint} — please approve the authorization prompt when it appears.</p>}
              {!enableBusy && lastEnableSummary && (
                <p className="sa-muted sa-fine">
                  Last enable: {lastEnableSummary.steps.map(step => ({ 'install-deps': 'packages installed', 'share-config': 'configuration written', reload: 'reloaded' }[step] || step)).join(', ') || 'applied'}
                  {lastEnableSummary.packagesInstalled ? ' — Samba packages were installed.' : ''}
                </p>
              )}
            </>
          )}
        </>}

        <div className="sa-subhead">Configuration</div>
        <div className="sa-form-two">
          <div className="sa-setting">
            <Field label="Trusted interfaces / networks" hint="Which networks may reach the share. 127.0.0.1 trusts only this machine — LAN clients need your local range, e.g. 192.168.1.0/24.">
              <input value={interfaces} onChange={e => setInterfaces(e.target.value)} placeholder="e.g. 192.168.1.0/24, eth0"/>
            </Field>
          </div>
          <div className="sa-setting">
            <Field label="Share name" hint="The share name appears on clients as “dumpbox-<user>”.">
              <input value={shareName} maxLength={32} onChange={e => setShareName(e.target.value)}/>
            </Field>
          </div>
          <div className="sa-setting">
            <Field label="Share description" hint="Shown to network clients next to the server name.">
              <input value={description} maxLength={120} onChange={e => setDescription(e.target.value)} placeholder="dumpbox NAS"/>
            </Field>
          </div>
        </div>
        <p className="sa-muted sa-fine">Authentication: account username plus a dedicated SMB password. Guest access is disabled, SMB2 or newer is required, and encryption is mandatory.</p>
        <div className="sa-actions"><Button variant="primary" disabled={working} onClick={saveConfig}>Save SMB settings</Button></div>

        {smb.pendingCommands?.length > 0 && <details className="sa-details"><summary>Provisioning instructions</summary><pre className="sa-codeblock">{smb.pendingCommands.join('\n')}</pre></details>}
      </details>

      <div className="sa-subhead">SMB users</div>
      <p className="sa-muted sa-fine">Each user is an existing dumpbox account with a separate SMB password — the password you set here is what network file managers use. It is never shown again after saving.</p>
      {!smb.users?.configured?.length ? <Empty icon={Users} title="No SMB users yet">Add one below — they must be existing dumpbox accounts.</Empty>
        : <ul className="sa-list">{smb.users?.configured?.map(u => {
          const a = acctByUsername.get(u.username);
          let tone = 'off';
          let label = 'Unix account missing';
          if (a && a.exists && a.uid !== 0) {
            if (Array.isArray(passdbNames) && passdbNames.includes(a.unixUsername || a.username)) {
              tone = 'ok'; label = 'Samba account ready (password set)';
            } else if (Array.isArray(passdbNames)) {
              tone = 'warn'; label = 'Samba account missing — provisioning required';
            } else {
              tone = 'info'; label = 'Unix account ready · password status needs an authorized host check';
            }
          } else if (a && a.exists) {
            label = 'Root account rejected';
          }
          const f = pwForms[u.username] || {};
          return <li key={u.username} className="sa-row">
            <div className="sa-row-main"><b>{u.username}</b><span className="sa-muted">Configured</span></div>
            <Pill tone={tone}>{label}</Pill>
            <button type="button" className="sa-iconbtn" aria-label={`Change SMB password for ${u.username}`} onClick={() => togglePwForm(u.username)}><KeyRound size={16}/></button>
            <button type="button" className="sa-iconbtn is-danger" aria-label={`Remove ${u.username}`} onClick={() => removeUser(u.username)}><Trash2 size={16}/></button>
            {f.open && (
              <div className="sa-form-two is-add-user" style={{ gridColumn: '1 / -1' }}>
                <Field label="New SMB password" hint="Separate from the dumpbox login password." error={f.error ? 'At least 8 characters and confirmed.' : ''}>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input aria-label={`New SMB password for ${u.username}`} type={f.showPw ? 'text' : 'password'} value={f.pw || ''} onChange={e => updatePwForm(u.username, 'pw', e.target.value)}/>
                    <button type="button" className="sa-iconbtn" aria-label={f.showPw ? `Hide new password for ${u.username}` : `Show new password for ${u.username}`} onClick={() => togglePwShow(u.username, 'showPw')}>{f.showPw ? <EyeOff size={16}/> : <Eye size={16}/>}</button>
                  </div>
                </Field>
                <Field label="Confirm new SMB password" error={f.cf && f.cf !== f.pw ? 'Passwords do not match.' : ''}>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input aria-label={`Confirm new SMB password for ${u.username}`} type={f.showCf ? 'text' : 'password'} value={f.cf || ''} onChange={e => updatePwForm(u.username, 'cf', e.target.value)}/>
                    <button type="button" className="sa-iconbtn" aria-label={f.showCf ? `Hide confirmation for ${u.username}` : `Show confirmation for ${u.username}`} onClick={() => togglePwShow(u.username, 'showCf')}>{f.showCf ? <EyeOff size={16}/> : <Eye size={16}/>}</button>
                  </div>
                </Field>
                <div className="sa-actions"><Button icon={KeyRound} variant="primary" disabled={working || !(f.pw && f.pw.length >= 8 && f.pw === f.cf)} onClick={() => changePassword(u.username)}>Change password</Button></div>
                {f.error && <p className="sa-muted sa-fine">{f.error}</p>}
              </div>
            )}
          </li>;
        })}</ul>}
      <div className="sa-form-two is-add-user">
        <Field label="dumpbox username" error={userTouched && !usernameOk ? 'Enter a username.' : ''}>
          <input aria-label="New SMB username" value={user.username} maxLength={80} onChange={e => setUser({ ...user, username: e.target.value })}/>
        </Field>
        <Field label="SMB password (min 8 characters)" hint="Separate from the dumpbox login password." error={userTouched && !passwordOk ? 'At least 8 characters.' : ''}>
          <input aria-label="New SMB password" type="password" value={user.password} onChange={e => setUser({ ...user, password: e.target.value })}/>
        </Field>
        <Field label="Confirm SMB password" error={userTouched && user.confirm.length > 0 && !confirmOk ? 'Passwords do not match.' : ''}>
          <input aria-label="Confirm new SMB password" type="password" value={user.confirm} onChange={e => setUser({ ...user, confirm: e.target.value })}/>
        </Field>
        <div className="sa-actions"><Button icon={Plus} onClick={addUser} disabled={working || !userOk}>Add user</Button></div>
      </div>
      {userTouched && !userOk && <p className="sa-muted sa-fine">Add user is enabled once the username is non-empty, the password has at least 8 characters, and both password fields match.</p>}
    </>}
  </Card>;
}

function BackupCard({ working, guard, setDialog, push }) {
  const picker = useRef(null);
  const pick = event => {
    const file = event.target.files?.[0]; event.target.value = '';
    if (!file) return;
    setDialog({ confirm: {
      title: 'Restore this backup?', tone: 'bad', eyebrow: 'REPLACES CURRENT DATA', confirmLabel: 'Restore and restart', requireText: 'RESTORE',
      body: <>Accounts, settings and files will be replaced by <b>{file.name}</b> ({formatBytes(file.size)}). Current files are kept beside the storage folder as a rollback copy, dumpbox restarts, and you may need to sign in again.</>,
      onConfirm: () => guard(async () => {
        const form = new FormData(); form.append('backup', file);
        const response = await fetch(prefix + '/api/admin/restore', { method: 'POST', credentials: 'same-origin', body: form });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error((typeof result.error === 'string' ? result.error : result.error?.message) || `Restore could not start (${response.status})`);
        window.setTimeout(() => window.location.reload(), 8000);
      }, 'Backup checked. dumpbox is restoring and restarting.'),
    } });
  };
  const download = () => setDialog({ confirm: { title: 'Create a full backup?', tone: 'warn', confirmLabel: 'Download backup', eyebrow: 'MAY TAKE A WHILE',
    body: 'File changes pause until the download finishes. Backups contain accounts, settings and stored files and can be large. SMB-shared files live in dumpbox storage and are included.',
    onConfirm: async () => { window.location.assign(`${prefix}/api/admin/backup`); push('Backup download started'); } } });
  return <Card title="Backup and restore" eyebrow="RECOVERY" icon={Archive} description="Download a full copy of dumpbox or restore a previous backup.">
    <div className="sa-actions">
      <Button icon={Archive} variant="primary" disabled={working} onClick={download}>Download backup</Button>
      <Button icon={Upload} disabled={working} onClick={() => picker.current?.click()}>Restore from backup…</Button>
      <input ref={picker} type="file" accept=".zip,application/zip" hidden onChange={pick}/>
    </div>
    <p className="sa-muted sa-fine">Download a backup before updating or moving storage. Restore only accepts a dumpbox backup .zip and asks you to confirm first.</p>
  </Card>;
}

/* ==========================================================================
   Services
   ========================================================================== */

function ServicesPage({ s, settings, working, updateFeatures, setDialog }) {
  const caps = useResource('/admin/host/capabilities');
  const f = s?.features;
  const toggle = (key, label, on, warning) => on && warning
    ? setDialog({ confirm: { title: `Turn off ${label}?`, tone: 'warn', confirmLabel: `Turn off ${label}`, body: warning, onConfirm: () => updateFeatures({ [key]: false }, `${label} turned off`) } })
    : updateFeatures({ [key]: !on }, `${label} turned ${!on ? 'on' : 'off'}`);
  const hostRows = caps.data?.capabilities;

  return <div className="sa-page">
    <PageHead title="Services" description="Turn server features on or off. Changes apply immediately."/>
    {settings.error && !s && <ErrorState error={settings.error} onRetry={settings.reload}/>}
    <Card flush>
      {!s ? <div className="sa-pad"><Skeleton lines={4}/></div> : <ul className="sa-list is-features">
        <FeatureRow icon={Wifi} title="Drop Rooms" description="Send files to someone with a short code or QR — no account needed by the receiver." on={f.dropRoomsEnabled} busy={working} onToggle={() => toggle('dropRoomsEnabled', 'Drop Rooms', f.dropRoomsEnabled)} meta={`${s.totals.activeRooms} active rooms`}/>
        <FeatureRow icon={Network} title="LocalDrop" description="Transfer files between devices on the same network with a temporary pairing code." on={f.localDropEnabled} busy={working} onToggle={() => toggle('localDropEnabled', 'LocalDrop', f.localDropEnabled)}/>
        <FeatureRow icon={Globe} title="Universal Drop" description="Receive files from any device over the internet through an isolated receiver. Senders need no account." on={f.universalDropEnabled} busy={working}
          onToggle={() => f.universalDropEnabled
            ? updateFeatures({ universalDropEnabled: false }, 'Universal Drop turned off')
            : setDialog({ confirm: { title: 'Turn on Universal Drop?', tone: 'warn', confirmLabel: 'Turn on Universal Drop', body: 'Anyone with an active receiving link can upload files to this server, within that link’s limits. Uploads stay in a quarantine until you accept them. Public access also needs a tunnel and a public base URL below.', onConfirm: () => updateFeatures({ universalDropEnabled: true }, 'Universal Drop turned on') } })}/>
        <FeatureRow icon={UserPlus} title="App sign-up" description="Let dumpbox apps create new accounts through the public API. Accounts created this way are regular users." on={f.registrationEnabled} busy={working}
          onToggle={() => f.registrationEnabled ? updateFeatures({ registrationEnabled: false }, 'App sign-up turned off')
            : setDialog({ confirm: { title: 'Allow app sign-up?', tone: 'warn', confirmLabel: 'Allow sign-up', body: 'Anyone who can reach this server’s API will be able to create an account. Only enable this on trusted networks.', onConfirm: () => updateFeatures({ registrationEnabled: true }, 'App sign-up turned on') } })}/>
      </ul>}
    </Card>

    <UniversalDropCard s={s} working={working} updateFeatures={updateFeatures}/>

    <div className="sa-grid-2">
      <Card title="Activity counts" eyebrow="CONNECTIONS" icon={ClipboardList}>
        {!s ? <Skeleton lines={2}/> : <dl className="sa-facts is-stack">
          <div><dt>Temporary rooms</dt><dd>{s.totals.activeRooms}</dd></div>
          <div><dt>Upload-only links</dt><dd>{s.totals.activeUploadLinks}</dd></div>
        </dl>}
      </Card>
      <Card title="Host capabilities" eyebrow="THIS SERVER" icon={Server} description="What this installation can do on the host. Read-only.">
        {caps.loading && !hostRows ? <Skeleton lines={3}/> : caps.error ? <ErrorState error={caps.error} onRetry={caps.reload}/> : hostRows ? <dl className="sa-facts is-stack">
          <div><dt>Adapter</dt><dd>{caps.data.id}</dd></div>
          <div><dt>Service control</dt><dd><Pill tone={hostRows.serviceControl ? 'ok' : 'off'}>{hostRows.serviceControl ? 'Available' : 'Unavailable'}</Pill></dd></div>
          <div><dt>Service logs</dt><dd><Pill tone={hostRows.serviceLogs ? 'ok' : 'off'}>{hostRows.serviceLogs ? 'Available' : 'Unavailable'}</Pill></dd></div>
          <div><dt>Mount discovery</dt><dd><Pill tone={hostRows.mountDiscovery ? 'ok' : 'off'}>{hostRows.mountDiscovery ? 'Available' : 'Unavailable'}</Pill></dd></div>
          <div><dt>SMB server</dt><dd><Pill tone={hostRows.smbServer?.installed ? 'ok' : 'off'}>{hostRows.smbServer?.installed ? 'Installed' : 'Not installed'}</Pill></dd></div>
          <div><dt>NFS server</dt><dd><Pill tone={hostRows.nfsServer?.installed ? 'ok' : 'off'}>{hostRows.nfsServer?.installed ? 'Installed' : 'Not installed'}</Pill></dd></div>
        </dl> : null}
      </Card>
    </div>
    <Notice tone="info">Switches show whether a feature is enabled — not whether a device is connected. Network sharing (SMB and WebDAV) is managed from Network sharing.</Notice>
  </div>;
}

function FeatureRow({ icon: Icon, title, description, on, busy, onToggle, meta, children }) {
  return <li className="sa-feature">
    <span className="sa-feature-icon" aria-hidden="true"><Icon size={18}/></span>
    <div className="sa-feature-copy"><b>{title}</b><span className="sa-muted">{description}</span>{meta && <small className="sa-muted">{meta}</small>}{children}</div>
    <Pill tone={on ? 'ok' : 'off'}>{on ? 'On' : 'Off'}</Pill>
    <Switch checked={!!on} onChange={onToggle} busy={busy} label={`${title} ${on ? 'on' : 'off'}`}/>
  </li>;
}

const validPublicOrigin = value => {
  const text = String(value || '').trim();
  if (!text) return true;
  try {
    const u = new URL(text);
    return u.protocol === 'https:' && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash;
  } catch { return false; }
};

function UniversalDropCard({ s, working, updateFeatures }) {
  const f = s?.features || {};
  const [fileGb, setFileGb] = useState(2);
  const [totalGb, setTotalGb] = useState(10);
  const [baseUrl, setBaseUrl] = useState('');
  const [tunnel, setTunnel] = useState('none');
  useEffect(() => {
    setFileGb(f.universalDropMaxFileGb ?? 2);
    setTotalGb(f.universalDropMaxTotalGb ?? 10);
    setBaseUrl(f.universalDropPublicBaseUrl || '');
    setTunnel(f.universalDropTunnel || 'none');
  }, [f.universalDropMaxFileGb, f.universalDropMaxTotalGb, f.universalDropPublicBaseUrl, f.universalDropTunnel]);
  const gbOk = n => Number(n) >= 1 && Number(n) <= 1024;
  const limitsOk = gbOk(fileGb) && gbOk(totalGb) && Number(totalGb) >= Number(fileGb);
  const originOk = validPublicOrigin(baseUrl);
  const patch = {
    universalDropMaxFileGb: Number(fileGb),
    universalDropMaxTotalGb: Number(totalGb),
    universalDropPublicBaseUrl: String(baseUrl).trim(),
    universalDropTunnel: tunnel
  };
  const unchanged = patch.universalDropMaxFileGb === Number(f.universalDropMaxFileGb)
    && patch.universalDropMaxTotalGb === Number(f.universalDropMaxTotalGb)
    && patch.universalDropPublicBaseUrl === String(f.universalDropPublicBaseUrl || '')
    && patch.universalDropTunnel === String(f.universalDropTunnel || 'none');

  return <Card title="Universal Drop" eyebrow="PUBLIC RECEIVING" icon={Globe} description="Limits and public address for the isolated receiving service. Turning this on does not expose the main application.">
    {!s ? <Skeleton lines={2}/> : <>
      <div className="sa-grid-2 is-tight">
        <div className="sa-setting">
          <Field label="Maximum size per file (GB)" error={gbOk(fileGb) ? '' : 'Between 1 and 1,024 GB.'}><input type="number" min="1" max="1024" value={fileGb} onChange={e => setFileGb(e.target.value)}/></Field>
        </div>
        <div className="sa-setting">
          <Field label="Maximum total per link (GB)" error={gbOk(totalGb) && Number(totalGb) >= Number(fileGb) ? '' : 'At least the per-file limit, at most 1,024 GB.'}><input type="number" min="1" max="1024" value={totalGb} onChange={e => setTotalGb(e.target.value)}/></Field>
        </div>
      </div>
      <div className="sa-setting">
        <Field label="Public base URL" hint="Origin only, e.g. https://device.tailnet.ts.net — leave empty until a public endpoint exists." error={originOk ? '' : 'Use an https origin with no path, query or credentials.'}><input type="url" value={baseUrl} placeholder="Not configured" onChange={e => setBaseUrl(e.target.value)}/></Field>
      </div>
      <div className="sa-setting">
        <Field label="Tunnel provider" hint="Documentation only: tunnel setup is a command you run yourself; dumpbox does not enable it."><select value={tunnel} onChange={e => setTunnel(e.target.value)}><option value="none">None</option><option value="tailscale-funnel">Tailscale Funnel</option></select></Field>
      </div>
      <div className="sa-actions">
        <Button variant="primary" disabled={working || !limitsOk || !originOk || unchanged} onClick={() => updateFeatures(patch, 'Universal Drop configuration saved')}>Save configuration</Button>
      </div>
      {tunnel === 'tailscale-funnel' && <Notice tone="warn" title="Point Funnel at the receiver, never the app">
        Start the separate receiver process and run <code>tailscale funnel --bg --set-path=/u 3073</code>. It must target 127.0.0.1:3073 — the isolated Universal Drop listener — not the main app on port 3070. Set the public base URL above to the https origin shown by <code>tailscale funnel status</code>. No router port forwarding is needed. Disable with <code>tailscale funnel --https=443 --set-path=/u off</code>.
      </Notice>}
      <Notice tone="info">Anyone with an active receiving link can upload to that session, subject to its limits. Uploaded files stay in quarantine until you accept them. No public link is shown in Universal Drop until a public base URL is configured and reachable.</Notice>
    </>}
  </Card>;
}

/* ==========================================================================
   Activity: background jobs + audit log
   ========================================================================== */

const jobTone = status => ({ succeeded: 'ok', failed: 'bad', cancelled: 'off', running: 'info', pending: 'warn' }[status] || 'off');
const resultTone = result => result === 'success' ? 'ok' : result === 'failure' || result === 'denied' ? 'bad' : 'off';

const JOB_LABELS = {
  'maintenance.cleanup-staged-uploads': 'Clean up stale upload staging',
  'maintenance.cleanup-room-orphans': 'Remove orphaned Drop Room files',
  'maintenance.expire-rooms': 'Expire temporary rooms',
  'maintenance.expire-reservations': 'Release expired quota reservations',
  'maintenance.expire-localdrop': 'Expire LocalDrop pairings',
  'maintenance.expire-links': 'Expire share links',
  'maintenance.cleanup-pending-deletes': 'Finalize queued deletes',
  'maintenance.cleanup-resumable-uploads': 'Clean up stale resumable uploads',
  'storage.integrity': 'Storage integrity check',
  'storage.reconcile': 'Storage reconciliation',
};
const friendlyJobLabel = type => JOB_LABELS[type] || (String(type).split('.').pop() || type).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

function ActivityPage({ userList, guard, setDialog }) {
  const [tab, setTab] = useState('jobs');
  return <div className="sa-page">
    <PageHead title="Activity" description="Background jobs and the administrative audit trail."/>
    <Tabs label="Activity views" value={tab} onChange={setTab} items={[{ id: 'jobs', label: 'Background jobs' }, { id: 'audit', label: 'Audit log' }]}/>
    {tab === 'jobs' ? <JobsPanel guard={guard} setDialog={setDialog}/> : <AuditPanel userList={userList}/>}
  </div>;
}

function JobsPanel({ guard, setDialog }) {
  const jobs = useResource('/admin/jobs?limit=50');
  const list = jobs.data?.jobs || [];
  const cancel = job => setDialog({ confirm: { title: `Cancel job #${job.id}?`, tone: 'warn', confirmLabel: 'Cancel job', body: `The ${friendlyJobLabel(job.type)} job will be asked to stop. Work already done is not undone.`,
    onConfirm: () => guard(async () => { await api(`/admin/jobs/${job.id}/cancel`, { method: 'POST', json: {} }); await jobs.reload({ quiet: true }); }, 'Cancellation requested') } });
  return <Card flush className="sa-table-card" title="Background jobs" eyebrow="QUEUE" description="Latest 50 maintenance and storage jobs. Pending entries are scheduled cleanup work that runs on its own cadence." actions={<Button icon={RefreshCw} busy={jobs.loading} onClick={() => jobs.reload({ quiet: true })}>Refresh</Button>}>
    {jobs.loading && !jobs.data ? <div className="sa-pad"><Skeleton lines={4}/></div> : jobs.error ? <ErrorState error={jobs.error} onRetry={jobs.reload}/> : !list.length ? <Empty icon={ListChecks} title="No background jobs">Jobs appear here when dumpbox schedules cleanup or maintenance work.</Empty>
      : <div className="sa-tablewrap"><table className="sa-table sa-table-jobs"><thead><tr><th>Job</th><th>Status</th><th>Attempts</th><th>Updated</th><th>Detail</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
        {list.map(job => {
          const scheduled = job.status === 'pending' && job.available_at && job.available_at > Date.now();
          const statusLabel = job.cancel_requested_at && ['pending', 'running'].includes(job.status) ? 'Cancelling' : scheduled ? 'Scheduled' : job.status;
          return <tr key={job.id}>
            <td data-label="Job"><b>{friendlyJobLabel(job.type)}</b> <span className="sa-muted sa-job-id" title={job.type}>#{job.id}</span></td>
            <td data-label="Status" title={scheduled ? `Starts ${formatRelative(job.available_at)}` : undefined}><Pill tone={jobTone(job.status)}>{statusLabel}</Pill></td>
            <td data-label="Attempts">{scheduled ? '0/5' : `${job.attempts}/${job.max_attempts}`}</td>
            <td data-label="Updated" title={formatDate(job.updated_at)}>{formatRelative(job.updated_at)}</td>
            <td data-label="Detail" className="sa-ellipsis-cell">{job.last_error ? <span className="sa-err" title={job.last_error}>{job.last_error}</span> : <span className="sa-muted">—</span>}</td>
            <td className="sa-cell-actions">{['pending', 'running'].includes(job.status) && !job.cancel_requested_at && <Button onClick={() => cancel(job)}>Cancel</Button>}</td></tr>;
        })}
      </tbody></table></div>}
  </Card>;
}

function AuditPanel({ userList }) {
  const [items, setItems] = useState([]);
  const [state, setState] = useState({ loading: true, error: null, more: false, loadingMore: false });
  const names = useMemo(() => new Map(userList.map(account => [account.id, account.username])), [userList]);
  const load = useCallback(async before => {
    setState(current => ({ ...current, loading: !before, loadingMore: !!before, error: null }));
    try {
      const data = await api(`/admin/audit?limit=50${before ? `&before=${before}` : ''}`);
      setItems(current => before ? [...current, ...data.items] : data.items);
      setState({ loading: false, loadingMore: false, error: null, more: data.items.length === 50 });
    } catch (error) { setState({ loading: false, loadingMore: false, error: error.message, more: false }); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const friendlyAction = action => {
    const code = String(action);
    const known = {
      'account.password_change': 'Changed password',
      'account.username_change': 'Renamed account',
      'admin.user.password_reset': 'Reset password',
      'admin.user.create': 'Created account',
      'admin.user.delete': 'Deleted account',
      'admin.user.role_change': 'Changed role',
      'admin.user.enabled_change': 'Changed account status',
      'admin.user.quota_change': 'Changed quota',
      'admin.storage.migration.inventory': 'Started migration inventory',
      'admin.storage.migration.copy': 'Copied migration batch',
      'admin.storage.migration.verify': 'Verified staged files',
      'admin.storage.migration.cutover': 'Cut over storage',
      'admin.storage.migration.rollback': 'Rolled back migration',
      'storage.reconcile.remove': 'Removed orphaned file',
      'auth.login': 'Signed in',
      'auth.logout': 'Signed out',
      'auth.failure': 'Failed sign-in attempt',
    };
    if (known[code]) return known[code];
    const tail = code.split('.').pop() || code;
    return tail.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  };
  return <Card flush className="sa-table-card" title="Audit log" eyebrow="SECURITY" description="Most recent administrative events first. Opening this log is itself recorded." actions={<Button icon={RefreshCw} busy={state.loading} onClick={() => load()}>Refresh</Button>}>
    {state.loading && !items.length ? <div className="sa-pad"><Skeleton lines={5}/></div> : state.error && !items.length ? <ErrorState error={state.error} onRetry={() => load()}/> : !items.length ? <Empty icon={ClipboardList} title="No audit events yet"/>
      : <><div className="sa-tablewrap"><table className="sa-table"><thead><tr><th>When</th><th>Action</th><th>Result</th><th>Actor</th><th>Target</th><th>IP address</th></tr></thead><tbody>
        {items.map(item => <tr key={item.id}>
          <td data-label="When" title={formatDate(item.createdAt)}>{formatRelative(item.createdAt)}</td>
          <td data-label="Action"><code className="sa-code" title={item.action}>{friendlyAction(item.action)}</code></td>
          <td data-label="Result"><Pill tone={resultTone(item.result)}>{item.result}</Pill></td>
          <td data-label="Actor">{item.actorId == null ? <span className="sa-muted">System</span> : names.get(item.actorId) || `User #${item.actorId}`}</td>
          <td data-label="Target">{item.targetType ? <span>{item.targetType}{item.targetId ? <span className="sa-muted"> · {item.targetId}</span> : ''}</span> : <span className="sa-muted">—</span>}</td>
          <td data-label="IP"><span className="sa-muted">{item.requestIp || '—'}</span></td></tr>)}
      </tbody></table></div>
      {state.more && <div className="sa-loadmore"><Button busy={state.loadingMore} onClick={() => load(items[items.length - 1].id)}>Load older events</Button></div>}</>}
  </Card>;
}

/* ==========================================================================
   Maintenance
   ========================================================================== */

function MaintenancePage({ runtime, s, system, working, guard, setDialog, push, reloadCore }) {
  const rt = runtime.data;
  const sys = system.data;
  const sv = describeService(rt);
  const active = sv.tone === 'ok';
  const stateLabel = sv.loading ? 'Checking…' : sv.label;
  const [lines, setLines] = useState(100);
  const [filter, setFilter] = useState('');
  const [wrap, setWrap] = useState(true);
  const [logs, setLogs] = useState(null);
  const [logBusy, setLogBusy] = useState(false);
  const loadLogs = useCallback(async (count = lines) => {
    setLogBusy(true);
    try { setLogs(await api(`/admin/runtime/logs?lines=${count}`)); }
    catch (error) { setLogs({ supported: false, lines: [], reason: error.message }); }
    finally { setLogBusy(false); }
  }, [lines]);
  useEffect(() => { loadLogs(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = (logs?.lines || []).filter(line => !filter.trim() || line.toLowerCase().includes(filter.trim().toLowerCase()));
  const logRef = useRef(null);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [shown.length, logs]);
  const control = action => {
    const stop = action === 'stop';
    setDialog({ confirm: { title: stop ? 'Stop dumpbox?' : 'Start the dumpbox service?', tone: stop ? 'bad' : 'warn', confirmLabel: stop ? 'Stop dumpbox' : 'Start service', requireText: stop ? 'STOP' : undefined, eyebrow: stop ? 'THIS WILL DISCONNECT YOU' : 'PLEASE CONFIRM',
      body: stop ? 'The website becomes unavailable until dumpbox is started again. If you stop the same service that serves this page, you may need your Linux service manager to bring it back.' : 'dumpbox will be started through systemd.',
      onConfirm: async () => {
        try { await guard(() => api(`/admin/server/${action}`, { method: 'POST', json: { confirm: true } }), undefined, { quiet: stop }); }
        catch (error) { if (!stop) throw error; }
        push(stop ? 'Stop request sent. This page may disconnect now.' : 'Start request sent. Refreshing status…');
        window.setTimeout(() => { if (stop) window.location.reload(); else reloadCore(); }, 1800);
      } } });
  };
  const copyLogs = () => navigator.clipboard?.writeText(shown.join('\n')).then(() => push('Log lines copied')).catch(() => push('Could not copy logs', 'error'));

  return <div className="sa-page">
    <PageHead title="Maintenance" description="Service control, diagnostics and recovery."/>

    <Card title="dumpbox service" eyebrow="LIFECYCLE" icon={Power} description="What runs the server process, and whether systemd manages it."
      actions={<Pill tone={sv.tone}>{runtime.loading && !rt ? 'Checking…' : stateLabel}</Pill>}>
      {runtime.error && !rt ? <ErrorState error={runtime.error} onRetry={runtime.reload}/> : <>
        <dl className="sa-facts"><div><dt>Unit</dt><dd>{rt?.unit || 'dumpbox.service'}</dd></div><div><dt>Scope</dt><dd>{rt?.scope || '—'}</dd></div><div><dt>Version</dt><dd>{sys?.version || '—'}</dd></div><div><dt>Backend uptime</dt><dd>{rt?.process?.uptimeSeconds != null ? uptimeLabel(rt.process.uptimeSeconds) : sys ? uptimeLabel(sys.uptime) : '—'}</dd></div></dl>
        {sv.hint && <Notice tone={sv.tone === 'warn' ? 'warn' : 'info'}>{sv.hint}</Notice>}
        <div className="sa-actions">
          <Button icon={RefreshCw} busy={runtime.loading} onClick={() => runtime.reload({ quiet: true }).then(() => push('Service status refreshed'))}>Refresh status</Button>
          {sv.canStop === true && <Button icon={Square} variant="danger" disabled={working} onClick={() => control('stop')}>Stop…</Button>}
          {s?.restartAvailable && <Button icon={RefreshCw} disabled={working} onClick={() => setDialog({ confirm: restartConfirm({ guard, push }) })}>Restart</Button>}
        </div>
        {!rt?.reason && <p className="sa-muted sa-fine">Uptime is the running backend process. Stop is only offered when the systemd service itself is running — starting a second instance on the same port is never offered.</p>}
      </>}
    </Card>

    <Card title="Service logs" eyebrow="DIAGNOSTICS" icon={FileText} description="Recent journal entries for the dumpbox service. Sensitive-looking values are redacted where recognised.">
      <div className="sa-logbar">
        <label className="sa-search"><Search size={15} aria-hidden="true"/><input aria-label="Filter log lines" placeholder="Filter lines" value={filter} onChange={event => setFilter(event.target.value)}/></label>
        <Segmented label="Number of lines" value={lines} onChange={count => { setLines(count); loadLogs(count); }} items={[{ id: 50, label: '50' }, { id: 100, label: '100' }, { id: 200, label: '200' }]}/>
        <Button onClick={() => setWrap(value => !value)} aria-pressed={wrap}>{wrap ? 'Wrap on' : 'Wrap off'}</Button>
        <Button icon={Copy} disabled={!shown.length} onClick={copyLogs}>Copy</Button>
        <Button icon={RefreshCw} busy={logBusy} onClick={() => loadLogs()}>Refresh</Button>
      </div>
      {logs?.reason && <Notice tone="info">{logs.reason}</Notice>}
      {rt?.mode === 'managed-stopped' && logs?.supported && shown.length > 0 && <Notice tone="warn">Journal entries below are historical — the service is not currently active.</Notice>}
      {logBusy && !logs ? <Skeleton lines={5}/> : logs?.supported && shown.length ? <pre ref={logRef} className={cx('sa-log', !wrap && 'is-nowrap')} tabIndex={0} aria-label="Service log output">{shown.join('\n')}</pre>
        : <Empty icon={FileText} title={logs?.supported ? (filter ? 'No lines match that filter' : 'No journal entries returned') : 'Logs unavailable'}>{logs?.supported ? 'Try clearing the filter or refreshing.' : rt?.mode === 'uninstalled' ? 'No journal exists because the service is not installed.' : 'Service logs are not available for this installation.'}</Empty>}
    </Card>

    <Card title="Updates and recovery" eyebrow="SAFETY" icon={ShieldCheck}>
      <ul className="sa-checks">
        <li className="sa-check"><span className="sa-check-dot is-ok" aria-hidden="true"><Check size={13}/></span><b>Backup and restore</b><span className="sa-muted">Available in Storage. Download a backup before any update.</span></li>
        <li className="sa-check"><span className="sa-check-dot is-off" aria-hidden="true">–</span><b>In-app updates</b><span className="sa-muted">Not available. Updates stay disabled until dumpbox has verified release packages and rollback. Don’t upload an arbitrary archive as an update.</span></li>
      </ul>
    </Card>
  </div>;
}

export { MigrationCard, CreateAccountDialog, AuditPanel, JobsPanel, MaintenancePage, SetupGuide, QuotaCard, SmbCard };
export default AdminApp;
