import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button, Card, Input } from '@/components/ui';
import { adminRequest } from './api.js';
import { Account, AccountPicker, Confirmation, Loading, RequestError, accessDate, accountLabel, useConfirmation } from './AdminControls.jsx';

function removalMessage(member, name, envEmails) {
  const who = accountLabel(member);
  if (member.is_admin) return `Remove explicit access for ${who}? They will keep access to ${name} through their Commons admin role.`;
  if (envEmails.some((email) => email.toLowerCase() === member.email?.toLowerCase())) {
    return `Remove explicit access for ${who}? They will keep access to ${name} through the legacy allowlist.`;
  }
  return `Remove access for ${who}? They will lose access to ${name}.`;
}

const historyActions = {
  grant: 'Access granted', revoke: 'Access removed', invite: 'Invite sent',
  cancel_invite: 'Invite cancelled', claim_invite: 'Invite claimed',
};

export default function ProjectAccess({ project, ...props }) {
  return <AccessPanel key={project} project={project} {...props} />;
}

function AccessPanel({ project, title, description, describeRemoval = removalMessage, peopleLink, onAccessLost }) {
  const path = `/projects/${encodeURIComponent(project)}`;
  const [data, setData] = useState(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [email, setEmail] = useState('');
  const confirmation = useConfirmation();
  const refresh = () => {
    setSaving(true);
    setRevision((value) => value + 1);
  };

  const loadAccess = useCallback(async (signal) => {
    setLoadError('');
    try {
      const result = await adminRequest(`${path}/access`, { signal });
      if (signal?.aborted) return false;
      setData(result);
      return true;
    } catch (err) {
      if (signal?.aborted) return false;
      if (err.status === 401 || err.status === 403) onAccessLost?.(err.status);
      setLoadError(err.message);
      return false;
    }
  }, [path, onAccessLost]);

  useEffect(() => {
    const controller = new AbortController();
    loadAccess(controller.signal).finally(() => {
      if (!controller.signal.aborted) setSaving(false);
    });
    return () => controller.abort();
  }, [loadAccess, revision]);

  async function mutate(endpoint, options, onSuccess) {
    setSaving(true);
    setError('');
    setStatus('');
    try {
      await onSuccess(await adminRequest(`${path}${endpoint}`, options));
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost?.(err.status);
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  function invite(body) {
    return mutate('/members', { method: 'POST', body }, async (result) => {
      if (body.email) setEmail('');
      setStatus(result.kind === 'invite' ? `Invite created for ${result.email}.` : `Access granted to ${accountLabel(result)}.`);
      await loadAccess();
    });
  }

  function remove(member) {
    return mutate(`/members/${encodeURIComponent(member.user_id)}`, { method: 'DELETE' }, async (result) => {
      if (result?.revoked === false) {
        const refreshed = await loadAccess();
        confirmation.close();
        if (refreshed) setStatus('This membership was already removed. Refreshed the roster.');
        return;
      }
      setData((current) => ({ ...current, members: current.members.filter((entry) => entry.user_id !== member.user_id) }));
      confirmation.close();
      setStatus(`Removed explicit access for ${accountLabel(member)}.`);
      await loadAccess();
    });
  }

  function cancelInvite(inviteEmail) {
    return mutate('/invites/cancel', { method: 'POST', body: { email: inviteEmail } }, async (result) => {
      if (result?.cancelled === false) {
        const refreshed = await loadAccess();
        confirmation.close();
        if (refreshed) setStatus('This invite was already claimed or removed. Refreshed the roster — review active members before revoking access.');
        return;
      }
      setData((current) => ({ ...current, invites: current.invites.filter((entry) => entry.email !== inviteEmail) }));
      confirmation.close();
      setStatus(`Cancelled the invite for ${inviteEmail}.`);
      await loadAccess();
    });
  }

  async function copyLink() {
    setError('');
    setStatus('');
    try {
      await navigator.clipboard.writeText(data.url);
      setStatus('Project link copied.');
    } catch {
      setError('Could not copy the link. Copy it from the project link below.');
    }
  }

  const name = data?.name || project;
  const busy = saving || Boolean(loadError) || Boolean(confirmation.pending);
  return <Card className="admin-panel admin-card admin-project-access">
    <header>
      <h3>{title || `${name} access`}</h3>
      {data?.url && <div className="admin-copy">
        <a className="admin-action-link" href={data.url}>Open {name} ↗</a>
        <Button variant="outline" onClick={copyLink}>Copy link</Button>
      </div>}
    </header>
    {(description || data) && <p className="admin-muted">{description ?? `Manage who can access ${name}.`}</p>}
    {loadError && <RequestError error={loadError} onRetry={refresh} />}
    {error && <RequestError error={error} />}
    {status && <p role="status">{status}</p>}
    {!data && !loadError && <Loading label="Loading project access" />}
    {data && <>
      <section className="admin-subpanel">
        <h4>Invite someone</h4>
        <form className="admin-controls" onSubmit={(event) => {
          event.preventDefault();
          if (!busy && email.trim()) invite({ email: email.trim() });
        }}>
          <label>Email address<Input type="email" autoComplete="email" maxLength={320} required value={email}
            disabled={busy} onChange={(event) => setEmail(event.target.value)} /></label>
          <Button type="submit" disabled={busy} data-agent-confirm={`Grant project access or create an email invite for ${name}`}>Invite by email</Button>
        </form>
        <details className="admin-disclosure">
          <summary>Find a Commons account</summary>
          <AccountPicker action="Grant access to" busy={busy} confirmation={`Grant access to ${name}`}
            exclude={(account) => data.members.some((member) => member.user_id === account.user_id) || data.admins.some((admin) => admin.user_id === account.user_id)}
            onPick={(account) => invite({ user_id: account.user_id })} onAccessLost={onAccessLost} />
        </details>
      </section>
      <section className="admin-subpanel">
        <h4 ref={confirmation.fallback} tabIndex={-1}>Invited members</h4>
        {data.members.length ? <div className="admin-roster"><table>
          <thead><tr><th scope="col">Account</th><th scope="col">Granted access</th><th scope="col">Actions</th></tr></thead>
          <tbody>{data.members.map((member) => <tr key={member.user_id}>
            <td><Account account={member} /> {member.is_admin && <Badge variant="accent">Commons admin</Badge>}</td>
            <td>{accessDate(member.created_at)}{member.granted_by_label && <span className="admin-user-email">By {member.granted_by_label}</span>}
              {member.claimed_at && <span className="admin-user-email">Claimed {accessDate(member.claimed_at)}</span>}</td>
            <td>
              <Button variant="outline" disabled={busy} aria-label={`Remove ${accountLabel(member)}`}
                onClick={(event) => confirmation.open(event, member)}>Remove</Button>
              {confirmation.pending === member && <Confirmation label="Confirm removal" busy={saving}
                message={describeRemoval(member, name, data.env_emails)} onCancel={confirmation.close} onConfirm={() => remove(member)} />}
            </td>
          </tr>)}</tbody>
        </table></div> : <p>No invited members</p>}
      </section>
      <section className="admin-subpanel">
        <h4>Pending email invites</h4>
        {data.invites.length ? <ul className="admin-account-list admin-project-invites">{data.invites.map((entry) => <li key={entry.email}>
          <div><strong>{entry.email}</strong><p className="admin-muted">{accessDate(entry.created_at)}{entry.invited_by_label && ` · By ${entry.invited_by_label}`}</p>
            {confirmation.pending === entry && <Confirmation label="Confirm invite cancellation" busy={saving}
              message={`Cancel the invite for ${entry.email}? They will no longer be able to claim it.`}
              onCancel={confirmation.close} onConfirm={() => cancelInvite(entry.email)} />}
          </div>
          <Button variant="outline" disabled={busy} aria-label={`Cancel invite for ${entry.email}`}
            onClick={(event) => confirmation.open(event, entry)}>Cancel</Button>
        </li>)}</ul> : <p>No pending email invites</p>}
      </section>
      <details className="admin-disclosure">
        <summary>Admins can always open it</summary>
        <p>Commons admins have automatic access to {name}. {peopleLink && <Link to={peopleLink}>Manage Commons roles in People</Link>}</p>
        {data.admins.length ? <ul className="admin-account-list">{data.admins.map((admin) => <li key={admin.user_id}><div><Account account={admin} /></div></li>)}</ul>
          : <p>No Commons admins listed</p>}
      </details>
      {data.env_emails.length > 0 && <section className="admin-subpanel">
        <h4>Legacy environment allowlist</h4>
        <p>These emails have access through the project’s environment configuration.</p>
        <ul className="admin-role-history">{data.env_emails.map((address) => <li key={address}>{address}</li>)}</ul>
      </section>}
      <details className="admin-disclosure">
        <summary>History</summary>
        {data.history.length ? <ul className="admin-role-history">{data.history.map((entry) => <li key={entry.id}>
          <strong>{entry.target_label || entry.target_email || entry.target_user_id}</strong> · {historyActions[entry.action] || entry.action.replaceAll('_', ' ')}
          <br /><span>{entry.actor_label || 'System'} · {accessDate(entry.created_at)}</span>
        </li>)}</ul> : <p>No access history</p>}
      </details>
    </>}
  </Card>;
}
