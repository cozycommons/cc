import React, { useEffect, useRef, useState } from 'react';
import { adminRequest } from './api.js';
import { Badge, Button, Input } from '@/components/ui';
import { Loading, RequestError } from './AdminControls.jsx';

export default function Users({ onAccessLost, onRoleChanged }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState(null);
  const [history, setHistory] = useState(null);
  const [historyError, setHistoryError] = useState('');
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const refreshAll = () => {
    setRefresh((n) => n + 1);
    setHistoryRefresh((n) => n + 1);
  };
  const [error, setError] = useState('');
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
  }, [historyRefresh, onAccessLost]);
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
  return <section ref={section} className="admin-panel admin-card admin-users" aria-busy={busy}>
    <header><h2 ref={heading} tabIndex={-1}>People</h2><Button variant="outline" disabled={busy} onClick={refreshAll}>Refresh users</Button></header>
    <p className="admin-muted">Admins can open this console, access Cozy Chat, and manage all Cozy Apps.</p>
    <form className="admin-controls" onSubmit={(event) => { event.preventDefault(); setOffset(0); setFilter(search.trim()); setRefresh((n) => n + 1); }}>
      <label>Search users<Input type="search" maxLength={200} placeholder="Name or email" value={search} disabled={busy} onChange={(event) => setSearch(event.target.value)} /></label>
      <Button type="submit" variant="outline" disabled={busy}>Search</Button>
    </form>
    {error && <p className="admin-error" role="alert">{error}</p>}
    {pending && <section className="admin-role-confirm" role="region" aria-label="Confirm role change" onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setPending(null); }}>
      <p>Make <strong>{pending.email}</strong> {pending.role === 'admin' ? 'a member' : 'an admin'}?</p>
      <div className="admin-controls"><Button ref={confirmation} data-agent-confirm="Change this account’s Commons role" disabled={busy} onClick={changeRole}>{busy ? 'Saving…' : 'Confirm role change'}</Button><Button variant="outline" disabled={busy} onClick={() => setPending(null)}>Cancel</Button></div>
    </section>}
    {!data ? !error && <Loading label="Loading users" /> : <>
      {!data.users.length ? <p>No users found</p> : <div className="admin-roster"><table><thead><tr><th scope="col">Account</th><th scope="col">Commons role</th><th scope="col">Action</th></tr></thead><tbody>{data.users.map((user) => <tr key={user.user_id}>
        <td><strong>{user.display_name || user.email}</strong><span className="admin-user-email">{user.email}</span>{!user.verified && <Badge variant="muted">Unverified</Badge>}</td><td><Badge variant={user.role === 'admin' ? 'accent' : 'muted'}>{user.role === 'admin' ? 'Admin' : 'Member'}</Badge></td>
        <td><Button variant="outline" disabled={busy || Boolean(pending) || (!user.verified && user.role !== 'admin')} data-role-action-for={user.user_id} aria-label={`Make ${user.email} ${user.role === 'admin' ? 'a member' : 'an admin'}`} onClick={(event) => { trigger.current = event.currentTarget; setPending(user); }}>{user.role === 'admin' ? 'Make member' : 'Make admin'}</Button></td>
      </tr>)}</tbody></table></div>}
      <div className="admin-controls"><Button variant="outline" disabled={busy || Boolean(pending) || offset === 0} onClick={() => setOffset((n) => Math.max(0, n - 50))}>Previous</Button><span>Page {offset / 50 + 1}</span><Button variant="outline" disabled={busy || Boolean(pending) || !data.has_more} onClick={() => setOffset((n) => n + 50)}>Next</Button></div>
    </>}
    <details className="admin-disclosure"><summary>Recent role changes</summary>
      {historyError ? <RequestError error={historyError} onRetry={() => setHistoryRefresh((n) => n + 1)} />
        : !history ? <Loading label="Loading role history" /> : !history.length ? <p>No role changes</p> : <ul className="admin-role-history">{history.map((entry) => <li key={entry.id}><strong>{entry.user_label || entry.user_id}</strong>: {entry.old_role} → {entry.new_role}<br /><span>{entry.actor_label || (entry.source === 'migration' ? 'Initial migration' : 'Trusted recovery')} · {new Date(entry.created_at).toLocaleString()}</span></li>)}</ul>}
    </details>
  </section>;
}
