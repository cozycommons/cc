import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { Badge, Button, Input, Skeleton } from '@/components/ui';
import { adminRequest } from './api.js';

export const accountLabel = (account) => account.display_name || account.email || account.user_id;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
export const accessDate = (date) => date ? dateFormat.format(new Date(date)) : '—';

export function Loading({ label }) {
  return <div role="status" className="admin-loading">
    <span>{label}…</span><Skeleton className="admin-skeleton" />
  </div>;
}

export function RequestError({ error, onRetry }) {
  return <div className="admin-request-error">
    <p className="admin-error" role="alert">{error}</p>
    {onRetry && <Button variant="outline" onClick={onRetry}>Retry</Button>}
  </div>;
}

export function Account({ account }) {
  const name = accountLabel(account);
  return <><strong>{name}</strong>
    {account.email && account.email !== name && <span className="admin-user-email">{account.email}</span>}
    {account.verified === false && <Badge variant="muted">Unverified</Badge>}
  </>;
}

export function useConfirmation() {
  const [pending, setPending] = useState(null);
  const trigger = useRef(null);
  const fallback = useRef(null);
  useEffect(() => {
    if (pending || !trigger.current) return;
    (trigger.current.isConnected ? trigger.current : fallback.current)?.focus();
    trigger.current = null;
  }, [pending]);
  return {
    pending, fallback, close: () => setPending(null),
    open: (event, item) => { trigger.current = event.currentTarget; setPending(item); },
  };
}

export function Confirmation({ label, message, busy, onCancel, onConfirm }) {
  const confirm = useRef(null);
  useEffect(() => { confirm.current?.focus(); }, []);
  return <section className="admin-role-confirm" aria-label={label} onKeyDown={(event) => {
    if (event.key === 'Escape' && !busy) onCancel();
  }}>
    <p>{message}</p>
    <div className="admin-controls">
      <Button ref={confirm} variant="destructive" data-agent-confirm={message} disabled={busy} onClick={onConfirm}>{label}</Button>
      <Button variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </section>;
}

export function Row({ name, details, to }) {
  return <li><Link className="admin-row" to={to}>
    <span><strong>{name}</strong><span className="admin-user-email">{details}</span></span>
    <ChevronRight size={18} aria-hidden="true" />
  </Link></li>;
}

export function AccountPicker({ label, busy, confirmation, exclude, onPick, onAccessLost }) {
  const [input, setInput] = useState('');
  const [request, setRequest] = useState({ query: '', offset: 0 });
  const [found, setFound] = useState(null);
  const [error, setError] = useState('');
  const typed = input.trim();

  useEffect(() => {
    if (typed === request.query) return undefined;
    const timer = setTimeout(() => { setFound(null); setRequest({ query: typed, offset: 0 }); }, 300);
    return () => clearTimeout(timer);
  }, [typed, request.query]);

  useEffect(() => {
    const { query, offset } = request;
    if (!query) return undefined;
    const controller = new AbortController();
    setError('');
    adminRequest(`/users?search=${encodeURIComponent(query)}&offset=${offset}`, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setFound((previous) => ({
        users: [...new Map([...(offset ? previous.users : []), ...data.users].map((account) => [account.user_id, account])).values()],
        more: data.has_more,
      }));
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost?.(err.status);
      setError(err.message);
    });
    return () => controller.abort();
  }, [request, onAccessLost]);

  const candidates = found?.users.filter((account) => !exclude(account)) || [];
  return <div className="admin-picker">
    <Input type="search" aria-label={label} placeholder={label} value={input} maxLength={200} onChange={(event) => setInput(event.target.value)} />
    {typed && <>
      {!found && !error && <Loading label="Searching" />}
      {error && <RequestError error={error} onRetry={() => setRequest({ ...request })} />}
      {found && !error && !candidates.length && <p className="admin-muted">Nobody found.</p>}
      {candidates.length > 0 && <ul className="admin-list">{candidates.map((account) => <li key={account.user_id} className="admin-member">
        <div><Account account={account} /></div>
        <Button variant="outline" aria-label={`Add ${accountLabel(account)}`} data-agent-confirm={confirmation}
          disabled={busy || !account.verified} onClick={() => { setInput(''); setFound(null); onPick(account); }}>Add</Button>
      </li>)}</ul>}
      {found?.more && !error && <Button variant="ghost" onClick={() => setRequest({ ...request, offset: request.offset + 50 })}>Show more</Button>}
    </>}
  </div>;
}
