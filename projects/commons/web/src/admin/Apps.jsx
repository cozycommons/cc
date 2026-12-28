import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui';
import { adminRequest } from './api.js';
import { Account, AccountPicker, Confirmation, Loading, RequestError, Row, accountLabel, useConfirmation } from './AdminControls.jsx';

const appName = ({ name }) => name[0].toUpperCase() + name.slice(1).replaceAll('-', ' ');
const roles = { owner: 'Owner', contributor: 'Contributor', member: 'Member' };

function AppCard({ app, onUpdate, onAccessLost }) {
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
      setStatus(nextRole === 'none' ? `Removed ${who}.` : `${who} is now ${roles[nextRole]}.`);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      setError(err.message);
    } finally { setBusy(false); }
  }

  return <Card className="admin-panel admin-card admin-people" aria-label={name}>
    <header>
      <h2 ref={remove.fallback} tabIndex={-1}>{displayName}</h2>
      {app.status !== 'running' && app.status !== 'active' && <Badge variant="outline">{app.status}</Badge>}
      <a className="admin-action-link" href={url}>Open ↗</a>
    </header>
    <p className="admin-muted">{isPublic ? 'Anyone signed in' : 'Invite only'}</p>
    <AccountPicker label="Add by name or email" busy={busy || Boolean(removed)} confirmation="Grant an explicit role in this app"
      exclude={(account) => Object.hasOwn(members, account.user_id)} onPick={(account) => save(account, 'member')} onAccessLost={onAccessLost} />
    {error && <RequestError error={error} />}
    {status && <p role="status">{status}</p>}
    <ul className="admin-list" aria-label="People">{Object.entries(members).map(([id, role]) => {
      const account = { ...accounts?.[id], user_id: id };
      const who = accountLabel(account);
      return <li key={id}>
        <div className="admin-member">
          <div><Account account={account} /></div>
          {id === owner ? <Badge variant="muted">Owner</Badge> : <>
            <select className="admin-select" aria-label={`Role for ${who}`} value={role} disabled={busy || Boolean(removed)}
              onChange={(event) => save(account, event.target.value)}>
              {Object.entries(roles).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
            </select>
            <Button variant="ghost" size="icon" disabled={busy || Boolean(removed)} aria-label={`Remove ${who}`}
              onClick={(event) => remove.open(event, account)}><X aria-hidden="true" /></Button>
          </>}
        </div>
        {remove.pending?.user_id === id && <Confirmation label="Remove" busy={busy} onCancel={remove.close}
          message={isPublic ? `${removed} can still use ${displayName}. Anyone signed in can.` : `${removed} will lose access to ${displayName}.`}
          onConfirm={() => save(remove.pending, 'none')} />}
      </li>;
    })}</ul>
  </Card>;
}

export default function Apps({ project, linkTo, onAccessLost, first }) {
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
  const problem = error ? <RequestError error={error} onRetry={() => setRetry((value) => value + 1)} />
    : !apps && <Loading label="Loading" />;
  if (project) return selected ? <AppCard app={selected} onAccessLost={onAccessLost} onUpdate={update} />
    : <section className="admin-panel">{problem || <p>App not found.</p>}</section>;
  return <section className="admin-panel" aria-label="Apps">
    <h2>Apps</h2>
    <ul className="admin-list">
      {first}
      {apps?.map((app) => <Row key={app.name} name={appName(app)} to={linkTo(app.name)}
        details={`${app.visibility === 'public' ? 'Anyone signed in' : 'Invite only'}${app.status === 'running' || app.status === 'active' ? '' : ` · ${app.status}`}`} />)}
    </ul>
    {problem}
  </section>;
}
