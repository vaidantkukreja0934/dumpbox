import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, CircleAlert, Info, Loader2, MoreHorizontal, X } from 'lucide-react';

/* ==========================================================================
   Server Admin — shared presentational primitives.
   Everything here is skin-agnostic: structure + semantic class names only.
   All colour, radius, border and shadow decisions live in server-admin.css,
   which reads the active dumpbox theme tokens (html[data-skin], data-theme).
   ========================================================================== */

export const cx = (...parts) => parts.filter(Boolean).join(' ');

export const formatBytes = value => {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let n = bytes;
  let i = -1;
  do { n /= 1024; i += 1; } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)} ${units[i]}`;
};

export const formatDate = value => {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};

export const formatRelative = value => {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (seconds < 45) return 'Just now';
  const steps = [[60, 'minute'], [3600, 'hour'], [86400, 'day'], [2592000, 'month']];
  let unit = 'minute';
  let divisor = 60;
  for (const [limit, name] of steps) { if (seconds >= limit) { unit = name; divisor = limit; } }
  const amount = Math.floor(seconds / divisor);
  if (seconds >= 31536000) return formatDate(value);
  return `${amount} ${unit}${amount === 1 ? '' : 's'} ago`;
};

/* ---------- surfaces ---------- */

export function Card({ title, eyebrow, description, icon: Icon, actions, children, className = '', flush = false, tone = '' }) {
  return <section className={cx('sa-card', flush && 'is-flush', tone && `tone-${tone}`, className)}>
    {(title || actions || Icon) && <header className="sa-card-head">
      {Icon && <span className="sa-card-icon" aria-hidden="true"><Icon size={17}/></span>}
      <div className="sa-card-title">
        {eyebrow && <p className="sa-eyebrow">{eyebrow}</p>}
        {title && <h3>{title}</h3>}
        {description && <p className="sa-muted">{description}</p>}
      </div>
      {actions && <div className="sa-card-actions">{actions}</div>}
    </header>}
    {children}
  </section>;
}

export function PageHead({ title, description, actions }) {
  return <header className="sa-pagehead">
    <div><h2>{title}</h2>{description && <p className="sa-muted">{description}</p>}</div>
    {actions && <div className="sa-pagehead-actions">{actions}</div>}
  </header>;
}

export function Stat({ icon: Icon, label, value, note, loading }) {
  return <article className="sa-stat">
    <span className="sa-stat-icon" aria-hidden="true">{Icon && <Icon size={17}/>}</span>
    <span className="sa-stat-label">{label}</span>
    {loading ? <span className="sa-skel sa-skel-value"/> : <strong className="sa-stat-value">{value}</strong>}
    {loading ? <span className="sa-skel sa-skel-note"/> : <span className="sa-stat-note">{note}</span>}
  </article>;
}

/* ---------- status ---------- */

/* tone: ok | warn | bad | off | info — always paired with an icon/dot + text, never colour alone. */
export function Pill({ tone = 'off', children, dot = true, icon: Icon }) {
  return <span className={cx('sa-pill', `is-${tone}`)}>{Icon ? <Icon size={12}/> : dot && <i aria-hidden="true"/>}{children}</span>;
}

export function Progress({ value = 0, tone = '', label, segments }) {
  const pct = Math.max(0, Math.min(100, Number(value) || 0));
  if (segments) {
    return <div className="sa-progress is-segmented" role="img" aria-label={label}>
      {segments.map(segment => <span key={segment.key} className={`seg-${segment.key}`} style={{ width: `${Math.max(0, Math.min(100, segment.pct))}%` }} title={segment.title}/>)}
    </div>;
  }
  return <div className={cx('sa-progress', tone && `is-${tone}`)} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label={label}><span style={{ width: `${pct}%` }}/></div>;
}

export function Notice({ tone = 'info', title, children, action }) {
  const Icon = tone === 'bad' ? CircleAlert : tone === 'warn' ? AlertTriangle : tone === 'ok' ? Check : Info;
  return <div className={cx('sa-notice', `is-${tone}`)} role={tone === 'bad' ? 'alert' : 'status'}>
    <Icon size={16} aria-hidden="true"/>
    <div>{title && <b>{title}</b>}<span>{children}</span></div>
    {action}
  </div>;
}

/* ---------- loading / empty / error ---------- */

export function Skeleton({ lines = 3 }) {
  return <div className="sa-skeleton" aria-busy="true" aria-live="polite">{Array.from({ length: lines }, (_, i) => <span key={i} className="sa-skel" style={{ width: `${88 - i * 14}%` }}/>)}</div>;
}

export function Empty({ icon: Icon, title, children, action }) {
  return <div className="sa-empty">{Icon && <span className="sa-empty-icon" aria-hidden="true"><Icon size={20}/></span>}<b>{title}</b>{children && <p>{children}</p>}{action}</div>;
}

export function ErrorState({ error, onRetry, denied }) {
  return <div className="sa-empty is-error" role="alert">
    <span className="sa-empty-icon" aria-hidden="true"><CircleAlert size={20}/></span>
    <b>{denied ? 'Administrator access required' : 'This section could not load'}</b>
    <p>{denied ? 'Your account no longer has permission to manage the server.' : (error || 'Something went wrong while contacting the server.')}</p>
    {onRetry && !denied && <button type="button" className="btn sm" onClick={onRetry}>Try again</button>}
  </div>;
}

/* ---------- controls ---------- */

export function Switch({ checked, onChange, disabled, label, busy }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled || busy} className={cx('sa-switch', checked && 'is-on', busy && 'is-busy')} onClick={() => onChange(!checked)}><i/></button>;
}

export function Button({ children, variant = '', icon: Icon, busy, className = '', ...rest }) {
  return <button type="button" {...rest} disabled={rest.disabled || busy} className={cx('btn', 'sa-btn', variant && (variant === 'primary' ? 'primary' : variant), className)}>
    {busy ? <Loader2 size={15} className="sa-spin"/> : Icon && <Icon size={15}/>}{children}
  </button>;
}

export function Field({ label, hint, error, children }) {
  const id = useId();
  return <label className={cx('sa-field', error && 'has-error')} htmlFor={id}>
    <span className="sa-field-label">{label}</span>
    {React.cloneElement(children, { id, 'aria-invalid': error ? true : undefined, 'aria-describedby': hint || error ? `${id}-d` : undefined })}
    {(error || hint) && <small id={`${id}-d`} className={error ? 'is-error' : ''}>{error || hint}</small>}
  </label>;
}

export function Tabs({ items, value, onChange, label }) {
  return <div className="sa-tabs" role="tablist" aria-label={label}>
    {items.map(item => <button key={item.id} type="button" role="tab" aria-selected={value === item.id} className={value === item.id ? 'on' : ''} onClick={() => onChange(item.id)}>{item.label}</button>)}
  </div>;
}

export function Segmented({ items, value, onChange, label }) {
  return <div className="sa-seg" role="radiogroup" aria-label={label}>
    {items.map(item => <button key={String(item.id)} type="button" role="radio" aria-checked={value === item.id} className={value === item.id ? 'on' : ''} onClick={() => onChange(item.id)}>{item.label}</button>)}
  </div>;
}

/* Small popover menu for row actions. */
export function Menu({ label = 'More actions', items, disabled }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = event => { if (root.current && !root.current.contains(event.target)) setOpen(false); };
    const key = event => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key); };
  }, [open]);
  return <div className="sa-menu" ref={root}>
    <button type="button" className="sa-iconbtn" aria-haspopup="menu" aria-expanded={open} aria-label={label} disabled={disabled} onClick={() => setOpen(value => !value)}><MoreHorizontal size={17}/></button>
    {open && <div className="sa-menu-list" role="menu">
      {items.filter(Boolean).map(item => <button key={item.label} type="button" role="menuitem" disabled={item.disabled} title={item.title} className={item.danger ? 'is-danger' : ''} onClick={() => { setOpen(false); item.onSelect(); }}>{item.icon && <item.icon size={15}/>}{item.label}</button>)}
    </div>}
  </div>;
}

/* ---------- overlays (portalled so they escape the Settings modal's stacking context) ---------- */

function useEscape(onClose) {
  useEffect(() => {
    const key = event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [onClose]);
}

export function Dialog({ title, eyebrow, description, onClose, children, footer, tone = '', wide = false, busy = false }) {
  const ref = useRef(null);
  const titleId = useId();
  const guardedClose = useCallback(() => { if (!busy) onClose(); }, [busy, onClose]);
  useEscape(guardedClose);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const target = ref.current?.querySelector('[data-autofocus]') || ref.current?.querySelector('input,select,button:not(.sa-iconbtn)');
    target?.focus();
    const trap = event => {
      if (event.key !== 'Tab' || !ref.current) return;
      const all = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (all[all.length - 1] !== ref.current) return;
      const items = [...ref.current.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')].filter(el => !el.disabled && el.offsetParent !== null);
      if (!items.length) return;
      const i = items.indexOf(document.activeElement);
      if (event.shiftKey && i <= 0) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (!event.shiftKey && (i === items.length - 1 || i < 0)) { event.preventDefault(); items[0].focus(); }
    };
    document.addEventListener('keydown', trap, true);
    return () => { document.removeEventListener('keydown', trap, true); if (previous && previous.focus) previous.focus(); };
  }, []);
  return createPortal(<div className="sa-layer sa-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) guardedClose(); }}>
    <div ref={ref} className={cx('sa-dialog', tone && `is-${tone}`, wide && 'is-wide')} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="sa-dialog-head">
        <div>{eyebrow && <p className="sa-eyebrow">{eyebrow}</p>}<h2 id={titleId}>{title}</h2>{description && <p className="sa-muted">{description}</p>}</div>
        <button type="button" className="sa-iconbtn" onClick={guardedClose} aria-label="Close" disabled={busy}><X size={18}/></button>
      </header>
      <div className="sa-dialog-body">{children}</div>
      {footer && <footer className="sa-dialog-foot">{footer}</footer>}
    </div>
  </div>, document.body);
}

/* Confirmation for sensitive actions. `requireText` makes the person type a phrase to proceed. */
export function ConfirmDialog({ title, eyebrow = 'PLEASE CONFIRM', body, confirmLabel = 'Confirm', tone = 'warn', requireText, onConfirm, onClose, details }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = !requireText || typed.trim() === requireText;
  const run = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try { await onConfirm(); onClose(); }
    catch { setBusy(false); }
  };
  return <Dialog title={title} eyebrow={eyebrow} tone={tone} onClose={onClose} busy={busy}
    footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant={tone === 'bad' ? 'danger' : 'primary'} busy={busy} disabled={!ready} onClick={run} data-autofocus={requireText ? undefined : true}>{confirmLabel}</Button></>}>
    <div className="sa-dialog-copy">{body}</div>
    {details}
    {requireText && <Field label={<>Type <code>{requireText}</code> to continue</>}><input data-autofocus autoComplete="off" spellCheck="false" value={typed} onChange={event => setTyped(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') run(); }}/></Field>}
  </Dialog>;
}

/* ---------- toasts ---------- */

export function ToastLayer({ toasts, dismiss }) {
  return createPortal(<div className="sa-layer sa-toasts" aria-live="polite">
    {toasts.map(toast => <div key={toast.id} className={cx('sa-toast', toast.kind === 'error' && 'is-bad')} role={toast.kind === 'error' ? 'alert' : 'status'}>
      {toast.kind === 'error' ? <CircleAlert size={16}/> : <Check size={16}/>}<span>{toast.text}</span>
      <button type="button" onClick={() => dismiss(toast.id)} aria-label="Dismiss"><X size={14}/></button>
    </div>)}
  </div>, document.body);
}

export function useToasts() {
  const [toasts, setToasts] = useState([]);
  const dismiss = useCallback(id => setToasts(current => current.filter(item => item.id !== id)), []);
  const push = useCallback((text, kind = 'success') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts(current => [...current.slice(-2), { id, text, kind }]);
    window.setTimeout(() => dismiss(id), kind === 'error' ? 6000 : 3600);
  }, [dismiss]);
  return { toasts, push, dismiss };
}
