import React, {useEffect, useState} from 'react';
import {Button} from '@/components/ui/button';
import {commonsRequest} from '../components/commonsIdentity.js';

const permissions = {
  'arcade:release': 'Publish, stage, roll back and prune Arcade builds',
  'arcade:stage': 'Stage Arcade builds',
  'perf:read': 'Read performance reports',
};

function Approval({code, refresh}) {
  const [challenge, setChallenge] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    commonsRequest('/cli/auth/challenge?code=' + encodeURIComponent(code))
      .then(data => { if (!cancelled) setChallenge(data); })
      .catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [code]);

  async function decide(action) {
    setBusy(true);
    setError('');
    try {
      const result = await commonsRequest('/cli/auth/' + action, {method: 'POST', body: {user_code: code}});
      setChallenge({...challenge, status: result.status});
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (challenge?.status !== 'approved') return;
    const timer = setTimeout(refresh, 4500);
    return () => clearTimeout(timer);
  }, [challenge, refresh]);

  return <div className="rounded-xl bg-card p-4 [overflow-wrap:anywhere]">
    {error && <p className="cc-notice cc-notice--error text-destructive" role="alert">{error}</p>}
    {!challenge && !error && <p role="status">Checking sign-in…</p>}
    {challenge?.status === 'pending' && <>
      <h3 className="font-semibold">Allow CLI access for <bdi>{challenge.label}</bdi>?</h3>
      <p>Approve only if you started this sign-in and your terminal shows <strong><code>{code}</code></strong>.</p>
      {challenge.requires_admin && <p className="cc-account-muted">Only Commons admins can grant these permissions.</p>}
      <ul className="my-3 list-disc pl-5">{challenge.scopes.map(scope =>
        <li key={scope}>{permissions[scope]} <code className="text-xs">{scope}</code></li>)}</ul>
      <div className="cc-account-confirm">
        <Button disabled={busy} data-agent-confirm="Grants this CLI admin permissions" onClick={() => decide('approve')}>Approve</Button>
        <Button disabled={busy} variant="outline" data-agent-confirm="Denies this CLI sign-in" onClick={() => decide('deny')}>Deny</Button>
      </div>
    </>}
    {challenge && challenge.status !== 'pending' && <p role="status">
      {challenge.status === 'denied' ? 'Sign-in denied.' : 'Sign-in approved. Return to your terminal.'}
    </p>}
  </div>;
}

function KeyRow({item}) {
  const [confirm, setConfirm] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function revoke() {
    setBusy(true);
    setError('');
    try {
      await commonsRequest('/cli/tokens/' + encodeURIComponent(item.id) + '/revoke', {method: 'POST'});
      setRevoked(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return <li className="cc-account-connection">
    <div>
      <strong><bdi>{item.label}</bdi></strong> <code>{item.token_prefix}…</code>
      <p className="cc-account-muted">{item.scopes.join(', ')}</p>
      <p className="cc-account-muted">{item.last_used_at ? 'Last used ' + new Date(item.last_used_at).toLocaleString() : 'Never used'}</p>
      {error && <p className="cc-notice cc-notice--error text-destructive" role="alert">{error}</p>}
    </div>
    {revoked || item.revoked_at ? <span role="status">Revoked</span> : confirm ? <div className="cc-account-confirm">
      <Button variant="destructive" disabled={busy} data-agent-confirm="Revokes this CLI key immediately" onClick={revoke}>Confirm revocation</Button>
      <Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
    </div> : <Button variant="outline" aria-label={'Revoke ' + item.label} onClick={() => setConfirm(true)}>Revoke</Button>}
  </li>;
}

export default function CliAuth({code}) {
  const [keys, setKeys] = useState(null);
  const [error, setError] = useState('');
  const [revision, refresh] = React.useReducer(value => value + 1, 0);
  useEffect(() => {
    let cancelled = false;
    commonsRequest('/cli/tokens').then(data => {
      if (cancelled) return;
      setKeys(data?.tokens ?? []);
      setError('');
    }).catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [revision]);

  return <section id="cli-approve" className="cc-account-section" aria-labelledby="cli-heading">
    <h2 id="cli-heading">CLI &amp; Automation Keys</h2>
    {code && <Approval key={code} code={code} refresh={refresh} />}
    {error ? <p className="cc-notice cc-notice--error text-destructive" role="alert">{error} <Button variant="outline" onClick={refresh}>Retry</Button></p>
      : !keys ? <p role="status">Loading keys…</p>
        : keys.length ? <ul className="cc-account-connections">{keys.map(item =>
          <KeyRow key={item.id} item={item} />)}</ul>
          : <p className="cc-account-muted">Run <code>cozy auth login</code> in your terminal to connect a device.</p>}
  </section>;
}
