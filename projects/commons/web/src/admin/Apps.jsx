import React, { useEffect, useState } from 'react';
import { adminRequest } from './api.js';
import { Skeleton } from '../design/system/DataPatterns.jsx';

const roles = { owner: 'Owner', contributor: 'Contributor', member: 'Member' };

function roleOptions() {
  return Object.entries(roles).map(([value, label]) => <option key={value} value={value}>{label}</option>);
}

function AppCard({ app, users, onAccessLost }) {
  const [record, setRecord] = useState(app);
  const [person, setPerson] = useState('');
  const [role, setRole] = useState('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const { name, url, visibility, owner, members, accounts } = record;
  const candidates = users.filter((user) => !Object.hasOwn(members, user.user_id));

  async function save(userId, nextRole, account) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const updated = await adminRequest(`/apps/${name}/members/${userId}`, {
        method: 'PUT', body: { role: nextRole },
      });
      setRecord((previous) => ({
        ...previous, ...updated,
        accounts: account ? { ...previous.accounts, [userId]: account } : previous.accounts,
      }));
      if (account) { setPerson(''); setRole('member'); }
      const label = account || accounts?.[userId];
      const who = label?.display_name || label?.email || userId;
      setStatus(nextRole === 'none' ? `Removed the explicit role for ${who}.` : `Saved ${roles[nextRole]} for ${who}.`);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally { setBusy(false); }
  }

  return <section className="cc-data-panel admin-card admin-app" aria-label={name} aria-busy={busy}>
    <header>
      <h2><a href={url}>{name}</a></h2>
      <span className="cc-badge cc-badge--soft">{visibility === 'public' ? 'Public — signed-in users are automatically members' : 'Private'}</span>
      <span className="cc-caption">{record.status}</span>
    </header>
    {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    {status && <p className="cc-notice" role="status">{status}</p>}
    {Object.keys(members).length ? <div className="admin-table"><table>
      <thead><tr><th scope="col">Account</th><th scope="col">Role</th></tr></thead>
      <tbody>{Object.entries(members).map(([id, assignedRole]) => {
        const account = accounts?.[id];
        const label = account?.display_name || account?.email || id;
        return <tr key={id}>
          <td><strong>{label}</strong>{account?.email && account.email !== label && <span className="admin-user-email">{account.email}</span>}</td>
          <td><select className="cc-select" aria-label={`Role for ${label}`} value={assignedRole}
            disabled={busy || id === owner} onChange={(event) => void save(id, event.target.value)}>
            {id === owner ? <option value="owner">Owner (manifest)</option> : <>{roleOptions()}<option value="none">Remove</option></>}
          </select></td>
        </tr>;
      })}</tbody>
    </table></div> : <p>No explicit role assignments</p>}
    <form className="admin-controls" onSubmit={(event) => {
      event.preventDefault();
      const account = candidates.find(({ user_id }) => user_id === person);
      if (account && !busy) void save(person, role, account);
    }}>
      <label>Add person<select className="cc-select" value={candidates.some(({ user_id }) => user_id === person) ? person : ''}
        disabled={busy} onChange={(event) => setPerson(event.target.value)}>
        <option value="">{candidates.length ? 'Choose an account' : 'No available accounts'}</option>
        {candidates.map((user) => <option key={user.user_id} value={user.user_id}>
          {user.display_name && user.email ? `${user.display_name} (${user.email})` : user.display_name || user.email || user.user_id}
        </option>)}
      </select></label>
      <label>Role<select className="cc-select" value={role} disabled={busy} onChange={(event) => setRole(event.target.value)}>{roleOptions()}</select></label>
      <button className="cc-button cc-button--primary" disabled={busy || !candidates.some(({ user_id }) => user_id === person)}>Add</button>
    </form>
  </section>;
}

export default function Apps({ onAccessLost }) {
  const [apps, setApps] = useState(null);
  const [users, setUsers] = useState([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [userRetry, setUserRetry] = useState(0);
  const [userError, setUserError] = useState('');
  const [usersLoading, setUsersLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    adminRequest('/apps', { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setApps(data.apps);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    });
    return () => controller.abort();
  }, [retry, onAccessLost]);

  useEffect(() => {
    const controller = new AbortController();
    setUsersLoading(true);
    setUserError('');
    const path = '/users?offset=0' + (filter ? `&search=${encodeURIComponent(filter)}` : '');
    adminRequest(path, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setUsers(data.users);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else { setUsers([]); setUserError(err.message); }
    }).finally(() => {
      if (!controller.signal.aborted) setUsersLoading(false);
    });
    return () => controller.abort();
  }, [filter, userRetry, onAccessLost]);

  if (error) return <section className="cc-data-panel admin-card">
    <p className="cc-notice cc-notice--error" role="alert">{error}</p>
    <button className="cc-button cc-button--secondary" onClick={() => setRetry((value) => value + 1)}>Retry</button>
  </section>;
  if (!apps) return <Skeleton label="Loading Cozy Apps" />;
  if (!apps.length) return <p>No Cozy Apps found</p>;

  return <div>
    <form className="admin-controls" onSubmit={(event) => { event.preventDefault(); setFilter(search.trim()); }}>
      <label>Find an account<input className="cc-input" type="search" maxLength={200} placeholder="Name or email"
        value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <button className="cc-button cc-button--secondary">Search</button>
    </form>
    {usersLoading && <Skeleton label="Loading accounts" />}
    {userError && <p className="cc-notice cc-notice--error" role="alert">{userError} <button className="cc-button cc-button--secondary" onClick={() => setUserRetry((value) => value + 1)}>Retry</button></p>}
    {apps.map((app) => <AppCard key={app.name} app={app} users={usersLoading ? [] : users} onAccessLost={onAccessLost} />)}
  </div>;
}
