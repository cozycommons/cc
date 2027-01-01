import React, { useEffect, useRef, useState } from 'react';
import { adminRequest } from './api.js';
import { ChevronDown } from 'lucide-react';
import { Badge, Button, Input } from '@/components/ui';
import { Loading, RequestError } from './AdminControls.jsx';

const personName = ({ display_name: name }) => (name && !name.includes('@') ? name : 'No name');

export default function Users({ onAccessLost, onRoleChanged }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState(null);
  const [history, setHistory] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyRefresh, setHistoryRefresh] = useState(0);
  useEffect(() => {
    if (search.trim() === filter) return undefined;
    const timer = setTimeout(() => { setOffset(0); setFilter(search.trim()); }, 300);
    return () => clearTimeout(timer);
  }, [search, filter]);
  const refreshAll = () => {
    setRefresh((n) => n + 1);
    setHistoryRefresh((n) => n + 1);
  };
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const confirmation = useRef(null);
  const trigger = useRef(null);
  const returnFocusUserId = useRef(null);
  const section = useRef(null);
  const heading = useRef(null);
  useEffect(() => {
    if (pending) {
      confirmation.current?.focus();
    } else if (returnFocusUserId.current === null) {
      trigger.current?.focus();
      trigger.current = null;
    }
  }, [pending]);
  useEffect(() => {
    if (pending || busy || (!data && !error) || returnFocusUserId.current === null) return;
    const action = Array.from(section.current.querySelectorAll('[data-role-action-for]'))
      .find((button) => button.dataset.roleActionFor === returnFocusUserId.current && !button.disabled);
    (action ?? heading.current)?.focus();
    returnFocusUserId.current = null;
    trigger.current = null;
  }, [pending, busy, data, error]);
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setData(null); setError(''); setPending(null);
    adminRequest(`/users?search=${encodeURIComponent(filter)}&offset=${offset}`, { signal: controller.signal }).then((accounts) => {
      if (current) setData(accounts);
    }).catch((err) => {
      if (!current || err.name === 'AbortError') return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    });
    return () => { current = false; controller.abort(); };
  }, [filter, offset, refresh, onAccessLost]);
  useEffect(() => {
    if (!historyOpen) return undefined;
    const controller = new AbortController();
    setHistoryError('');
    adminRequest('/role-history', { signal: controller.signal }).then((audit) => {
      if (!controller.signal.aborted) setHistory(audit);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      setHistoryError(err.message);
    });
    return () => controller.abort();
  }, [historyOpen, historyRefresh, onAccessLost]);
  const changeRole = async () => {
    setBusy(true); setError('');
    try {
      await adminRequest(`/users/${encodeURIComponent(pending.user_id)}/role`, {
        method: 'PUT', body: { role: pending.role === 'admin' ? 'member' : 'admin', expected_role: pending.role },
      });
      returnFocusUserId.current = pending.user_id;
      setData(null);
      setPending(null); refreshAll(); onRoleChanged?.();
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally { setBusy(false); }
  };
  const shown = all || filter || offset > 0 ? data?.users : data?.users.slice(0, 6);
  const next = (user) => (user.role === 'admin' ? 'member' : 'admin');
  return <section ref={section} className="admin-panel admin-card admin-users" aria-busy={busy}>
    <h2 ref={heading} tabIndex={-1}>People</h2>
    <Input type="search" aria-label="Search people" maxLength={200} placeholder="Name or email" value={search} disabled={busy} onChange={(event) => setSearch(event.target.value)} />
    {error && <RequestError error={error} onRetry={refreshAll} />}
    {!data ? !error && <Loading label="Loading" /> : <>
      {!data.users.length ? <p>Nobody found.</p> : <ul className="admin-list">{shown.map((user) => <li key={user.user_id}>
        <button type="button" className="admin-row" disabled={busy} data-role-action-for={user.user_id}
          aria-label={`Details for ${personName(user)}`} aria-expanded={pending?.user_id === user.user_id}
          onClick={(event) => { trigger.current = event.currentTarget; setPending(pending?.user_id === user.user_id ? null : user); }}>
          <strong>{personName(user)}</strong>
          <span className="admin-row-end">
            {user.role === 'admin' ? <Badge variant="accent">Admin</Badge> : !user.verified && <Badge variant="muted">Unverified</Badge>}
            <ChevronDown size={18} aria-hidden="true" />
          </span>
        </button>
        {pending?.user_id === user.user_id && <section className="admin-role-confirm" role="region" aria-label="Person details" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setPending(null); }}>
          <p><strong>{user.email}</strong></p>
          <p>{user.role === 'admin' ? 'They will lose admin access.' : user.verified ? 'Admins can change anyone’s access.' : 'Unverified accounts can’t be admins.'}</p>
          <div className="admin-controls">{(user.verified || user.role === 'admin') && <Button ref={confirmation} data-agent-confirm="Change this account’s Commons role" disabled={busy} onClick={changeRole}>{busy ? 'Saving…' : `Make ${next(user)}`}</Button>}<Button variant="outline" disabled={busy} onClick={() => setPending(null)}>Cancel</Button></div>
        </section>}
      </li>)}</ul>}
      {data.users.length > shown.length && <Button variant="ghost" onClick={() => setAll(true)}>Show more</Button>}
      {shown.length === data.users.length && (offset > 0 || data.has_more) && <div className="admin-controls"><Button variant="outline" disabled={busy || offset === 0} onClick={() => setOffset((n) => Math.max(0, n - 50))}>Previous</Button><Button variant="outline" disabled={busy || !data.has_more} onClick={() => setOffset((n) => n + 50)}>Next</Button></div>}
    </>}
    <details className="admin-disclosure" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}><summary>History</summary>
      {historyError ? <RequestError error={historyError} onRetry={() => setHistoryRefresh((n) => n + 1)} />
        : !history ? <Loading label="Loading" /> : !history.length ? <p>No changes yet.</p> : <ul className="admin-role-history">{history.map((entry) => <li key={entry.id}><strong>{entry.user_label || entry.user_id}</strong>: {entry.old_role} → {entry.new_role}<br /><span>{entry.actor_label || (entry.source === 'migration' ? 'Initial setup' : 'System recovery')} · {new Date(entry.created_at).toLocaleString()}</span></li>)}</ul>}
    </details>
  </section>;
}
