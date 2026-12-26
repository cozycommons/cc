import React, { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Badge, Button, Card, Input } from '@/components/ui';
import { adminRequest } from './api.js';
import { Account, Confirmation, Loading, RequestError, accessDate, accountLabel, useConfirmation } from './AdminControls.jsx';

function removalMessage(member, name, envEmails) {
  const who = accountLabel(member);
  const listed = envEmails.some((email) => email.toLowerCase() === member.email?.toLowerCase());
  return member.is_admin || listed ? `${who} can still open ${name} as ${member.is_admin ? 'an admin' : 'part of its fixed list'}.` : `${who} will lose access to ${name}.`;
}

const historyActions = {
  grant: 'Added', revoke: 'Removed', invite: 'Invited',
  cancel_invite: 'Invite cancelled', claim_invite: 'Joined',
};

export default function ProjectAccess({ project, ...props }) {
  return <AccessPanel key={project} project={project} {...props} />;
}

function AccessPanel({ project, title, onAccessLost }) {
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
      setStatus(result.kind === 'invite' ? `Invited ${result.email}.` : `Added ${accountLabel(result)}.`);
      await loadAccess();
    });
  }

  function remove(member) {
    return mutate(`/members/${encodeURIComponent(member.user_id)}`, { method: 'DELETE' }, async (result) => {
      if (result?.revoked === false) {
        const refreshed = await loadAccess();
        confirmation.close();
        if (refreshed) setStatus('Already removed.');
        return;
      }
      setData((current) => ({ ...current, members: current.members.filter((entry) => entry.user_id !== member.user_id) }));
      confirmation.close();
      setStatus(`Removed ${accountLabel(member)}.`);
      await loadAccess();
    });
  }

  function cancelInvite(inviteEmail) {
    return mutate('/invites/cancel', { method: 'POST', body: { email: inviteEmail } }, async (result) => {
      if (result?.cancelled === false) {
        const refreshed = await loadAccess();
        confirmation.close();
        if (refreshed) setStatus('They already joined, or the invite was removed.');
        return;
      }
      setData((current) => ({ ...current, invites: current.invites.filter((entry) => entry.email !== inviteEmail) }));
      confirmation.close();
      setStatus(`Cancelled ${inviteEmail}.`);
      await loadAccess();
    });
  }

  async function copyLink() {
    setError('');
    setStatus('');
    try {
      await navigator.clipboard.writeText(data.url);
      setStatus('Link copied.');
    } catch {
      setError('Could not copy the link.');
    }
  }

  const name = data?.name || project;
  const busy = saving || Boolean(loadError) || Boolean(confirmation.pending);
  const removeButton = (label, item) => <Button variant="ghost" size="icon" disabled={busy} aria-label={label}
    onClick={(event) => confirmation.open(event, item)}><X aria-hidden="true" /></Button>;
  return <Card className="admin-panel admin-card admin-people">
    <header>
      <h2 ref={confirmation.fallback} tabIndex={-1}>{title || name}</h2>
      {data?.url && <>
        <Button variant="ghost" onClick={copyLink}>Copy link</Button>
        <a className="admin-action-link" href={data.url}>Open ↗</a>
      </>}
    </header>
    <p className="admin-muted">Admins and people you invite</p>
    {loadError && <RequestError error={loadError} onRetry={refresh} />}
    {error && <RequestError error={error} />}
    {status && <p role="status">{status}</p>}
    {!data && !loadError && <Loading label="Loading people" />}
    {data && <>
      <form className="admin-invite" onSubmit={(event) => {
        event.preventDefault();
        if (!busy && email.trim()) invite({ email: email.trim() });
      }}>
        <Input type="email" aria-label="Email" placeholder="Email" autoComplete="email" maxLength={320} required value={email}
          disabled={busy} onChange={(event) => setEmail(event.target.value)} />
        <Button type="submit" disabled={busy} data-agent-confirm={`Grant project access or create an email invite for ${name}`}>Invite</Button>
      </form>
      {data.members.length + data.invites.length > 0 && <ul className="admin-list" aria-label="People">
        {data.members.map((member) => <li key={member.user_id}>
          <div className="admin-member">
            <div><Account account={member} /></div>
            {member.is_admin && <Badge variant="accent">Admin</Badge>}
            {removeButton(`Remove ${accountLabel(member)}`, member)}
          </div>
          {confirmation.pending === member && <Confirmation label="Remove" busy={saving}
            message={removalMessage(member, name, data.env_emails)} onCancel={confirmation.close} onConfirm={() => remove(member)} />}
        </li>)}
        {data.invites.map((entry) => <li key={entry.email}>
          <div className="admin-member">
            <div><strong>{entry.email}</strong></div>
            <Badge variant="muted">Invited</Badge>
            {removeButton(`Cancel invite for ${entry.email}`, entry)}
          </div>
          {confirmation.pending === entry && <Confirmation label="Cancel invite" busy={saving}
            message={`${entry.email} will not be able to join.`} onCancel={confirmation.close} onConfirm={() => cancelInvite(entry.email)} />}
        </li>)}
      </ul>}
      {data.env_emails.length > 0 && <details className="admin-disclosure">
        <summary>Fixed list</summary>
        <ul className="admin-role-history">{data.env_emails.map((address) => <li key={address}>{address}</li>)}</ul>
      </details>}
      {data.history.length > 0 && <details className="admin-disclosure">
        <summary>History</summary>
        <ul className="admin-role-history">{data.history.map((entry) => <li key={entry.id}>
          <strong>{entry.target_label || entry.target_email || entry.target_user_id}</strong> · {historyActions[entry.action] || entry.action.replaceAll('_', ' ')}
          <br /><span>{entry.actor_label || 'System'} · {accessDate(entry.created_at)}</span>
        </li>)}</ul>
      </details>}
    </>}
  </Card>;
}
