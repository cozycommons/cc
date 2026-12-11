import React, { useEffect, useState } from 'react';
import { Badge, Button, Card } from '@/components/ui';
import { adminRequest } from './api.js';
import { Account, AccountPicker, Confirmation, Loading, RequestError, accountLabel, useConfirmation } from './AdminControls.jsx';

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
  const displayName = name[0].toUpperCase() + name.slice(1);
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
      <Badge variant="accent">{isPublic ? 'Public — signed-in users are automatically members' : 'Private — invite only'}</Badge>
      <Badge variant="outline">{app.status}</Badge>
      <a className="admin-action-link" href={url}>Open app ↗</a>
    </header>
    <p className="admin-muted">App owners can also manage members at <a href="https://apps.cozycommons.dev">apps.cozycommons.dev</a>.</p>
    {error && <RequestError error={error} />}
    {status && <p role="status">{status}</p>}
    <h3 ref={remove.fallback} tabIndex={-1}>People with explicit roles</h3>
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

export default function Apps({ project, onSelect, onAccessLost }) {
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
  return <section aria-label="Cozy Apps" className="admin-apps">
    {onSelect && <h3>Cozy Apps</h3>}
    {error ? <RequestError error={error} onRetry={() => setRetry((value) => value + 1)} />
      : !apps ? <Loading label="Loading Cozy Apps" />
      : !apps.length ? <p>No Cozy Apps found</p>
      : onSelect && <ul className="admin-project-list">{apps.map((app) => <li key={app.name}>
        <Button variant="outline" aria-pressed={project === app.name} onClick={() => onSelect(app.name)}>
          <strong>{app.name}</strong><Badge variant="muted">{app.visibility === 'public' ? 'Public' : 'Private'}</Badge>
          <span>{Object.keys(app.members).length} with roles · {app.status}</span>
        </Button>
      </li>)}</ul>}
    {(onSelect ? selected ? [selected] : [] : apps || []).map((app) => <AppCard key={app.name} app={app}
      onAccessLost={onAccessLost} onUpdate={(updated) => setApps((current) => current.map((item) => item.name === app.name ? updated : item))} />)}
  </section>;
}
