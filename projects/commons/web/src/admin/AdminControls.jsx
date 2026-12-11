import React, { useEffect, useRef, useState } from 'react';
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

export function AccountPicker({ action, busy, confirmation, exclude, onPick, onAccessLost }) {
  const [input, setInput] = useState('');
  const [request, setRequest] = useState({ query: '', offset: 0 });
  const [accounts, setAccounts] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const { query, offset } = request;
    setLoading(true);
    setError('');
    if (!offset) setAccounts([]);
    const search = query ? `search=${encodeURIComponent(query)}&` : '';
    adminRequest(`/users?${search}offset=${offset}`, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setAccounts((previous) => offset ? [...new Map([...previous, ...data.users].map((account) => [account.user_id, account])).values()] : data.users);
      setHasMore(data.has_more);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost?.(err.status);
      setError(err.message);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, onAccessLost]);

  const candidates = accounts.filter((account) => !exclude(account));
  return <div className="admin-picker">
    <form className="admin-controls" onSubmit={(event) => {
      event.preventDefault();
      setRequest({ query: input.trim(), offset: 0 });
    }}>
      <label>Find by name or email<Input type="search" value={input} maxLength={200} onChange={(event) => setInput(event.target.value)} /></label>
      <Button type="submit" variant="outline">Search</Button>
    </form>
    {loading && <Loading label="Loading accounts" />}
    {error && <RequestError error={error} onRetry={() => setRequest({ ...request })} />}
    {!loading && !error && !candidates.length && <p>No eligible results on the loaded pages.</p>}
    {!!candidates.length && <ul className="admin-account-list">
      {candidates.map((account) => <li key={account.user_id}>
        <div><Account account={account} />{!account.verified && <p className="admin-muted">Email verification is required to grant access.</p>}</div>
        <Button variant="outline" aria-label={`${action} ${accountLabel(account)}`} data-agent-confirm={confirmation}
          disabled={busy || !account.verified} onClick={() => onPick(account)}>{action}</Button>
      </li>)}
    </ul>}
    {hasMore && !loading && !error && <Button variant="outline" onClick={() => setRequest({ ...request, offset: request.offset + 50 })}>Load more</Button>}
  </div>;
}
