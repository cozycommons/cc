import React, { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui';
import { adminRequest } from './api.js';
import { Account, AccountPicker, Confirmation, Loading, RequestError, accountLabel, useConfirmation } from './AdminControls.jsx';

const appName = ({ name }) => name[0].toUpperCase() + name.slice(1).replaceAll('-', ' ');
const roles = { owner: 'Owner', contributor: 'Contributor', member: 'Member' };

function RoleSelect({ label, value, disabled, manifest, onChange }) {
  return <select className="admin-select" aria-label={label} value={value}
    disabled={disabled || manifest} onChange={(event) => onChange(event.target.value)}>
    {manifest ? <option value="owner">Owner (manifest)</option>
      : Object.entries(roles).map(([role, name]) => <option key={role} value={role}>{name}</option>)}
  </select>;
}

function AppCard({ app, onUpdate, onAccessLost }) {
  const [role, setRole] = useState('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const remove = useConfirmation();
  const { name, url, visibility, owner, members, accounts } = app;
  const isPublic = visibility === 'public';
  const displayName = appName(app);
  const removed = remove.pending && accountLabel(remove.pending);

  async function save(account, nextRole) {
    const { user_id: id } = account;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const updated = await adminRequest(`/apps/${encodeURIComponent(name)}/members/${encodeURIComponent(id)}`, {
        method: 'PUT', body: { role: nextRole },
      });
      onUpdate({ ...app, ...updated, accounts: { ...accounts, [id]: account } });
      if (nextRole === 'none') remove.close();
      const who = accountLabel(account);
      setStatus(nextRole === 'none' ? `Removed the explicit role for ${who}.` : `Saved ${roles[nextRole]} for ${who}.`);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      setError(err.message);
    } finally { setBusy(false); }
  }

  return <Card className="admin-panel admin-card" aria-label={name}>
    <header>
      <h2>{displayName}</h2>
      {app.status !== 'running' && app.status !== 'active' && <Badge variant="outline">{app.status}</Badge>}
      <a className="admin-action-link" href={url}>Open app ↗</a>
    </header>
    <p className="admin-muted">{isPublic ? 'Anyone signed in can use it.' : 'Only people listed here can use it.'}</p>
    {error && <RequestError error={error} />}
    {status && <p role="status">{status}</p>}
    <h3 ref={remove.fallback} tabIndex={-1}>People with a role</h3>
    {removed && <Confirmation label="Confirm removal" busy={busy} onCancel={remove.close}
      message={isPublic ? `${removed} will keep standard Member access because ${displayName} is public.` : `${removed} will lose access to ${displayName}.`}
      onConfirm={() => save(remove.pending, 'none')} />}
    {Object.keys(members).length ? <div className="admin-roster"><table>
      <thead><tr><th scope="col">Account</th><th scope="col">Role</th><th scope="col">Actions</th></tr></thead>
      <tbody>{Object.entries(members).map(([id, assignedRole]) => {
        const account = { ...accounts?.[id], user_id: id };
        const pinned = id === owner;
        return <tr key={id}>
          <td><Account account={account} /></td>
          <td><RoleSelect label={`Role for ${accountLabel(account)}`} value={pinned ? 'owner' : assignedRole}
            manifest={pinned} disabled={busy || Boolean(removed)} onChange={(next) => save(account, next)} />
            {pinned && <p className="admin-muted">Set in apps.json.</p>}
          </td>
          <td>{!pinned && <Button variant="outline" disabled={busy || Boolean(removed)}
            aria-label={`Remove ${accountLabel(account)}`} onClick={(event) => remove.open(event, account)}>Remove</Button>}</td>
        </tr>;
      })}</tbody>
    </table></div> : <p>No explicit role assignments</p>}
    <h3>Add person</h3>
    <div className="admin-controls"><label>Role<RoleSelect label="Role for new person" value={role} disabled={busy} onChange={setRole} /></label></div>
    <AccountPicker action="Add" busy={busy || Boolean(removed)} confirmation="Grant an explicit role in this app"
      exclude={(account) => Object.hasOwn(members, account.user_id)} onPick={(account) => save(account, role)} onAccessLost={onAccessLost} />
  </Card>;
}

export function AppRow({ name, details, onOpen }) {
  return <li><button type="button" className="admin-row" onClick={onOpen}>
    <span><strong>{name}</strong><span className="admin-user-email">{details}</span></span>
    <ChevronRight size={18} aria-hidden="true" />
  </button></li>;
}

export default function Apps({ project, onSelect, onAccessLost, first, back }) {
  const [apps, setApps] = useState(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    adminRequest('/apps', { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setApps(data.apps);
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      setError(err.message);
    });
    return () => controller.abort();
  }, [retry, onAccessLost]);

  const selected = apps?.find((app) => app.name === project);
  const update = (updated) => setApps((current) => current.map((item) => item.name === updated.name ? updated : item));
  if (selected) return <>{back}<AppCard key={selected.name} app={selected} onAccessLost={onAccessLost} onUpdate={update} /></>;
  return <section className="admin-panel" aria-label="Cozy Apps">
    <h2>Who can use each app</h2>
    <ul className="admin-list">
      {first}
      {apps?.map((app) => <AppRow key={app.name} name={appName(app)} onOpen={() => onSelect(app.name)}
        details={`${app.visibility === 'public' ? 'Anyone signed in' : 'Invite only'}${app.status === 'running' || app.status === 'active' ? '' : ` · ${app.status}`}`} />)}
    </ul>
    {error ? <RequestError error={error} onRetry={() => setRetry((value) => value + 1)} />
      : !apps ? <Loading label="Loading Cozy Apps" /> : !apps.length && <p>No Cozy Apps found</p>}
  </section>;
}
