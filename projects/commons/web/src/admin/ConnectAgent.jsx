import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, X } from 'lucide-react';
import { Button } from '@/components/ui';
import { adminRequest } from './api.js';
import { Loading } from './AdminControls.jsx';

function Rule({ allowed, children }) {
  const Icon = allowed ? Check : X;
  return <li data-allowed={allowed || undefined}><Icon size={20} aria-hidden="true" /><span>{children}</span></li>;
}

export default function ConnectAgent({ code, onAccessLost }) {
  const [ask, setAsk] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [accountId, setAccountId] = useState('');
  const [sending, setSending] = useState('');
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setAsk(null); setAnswer(''); setError('');
    Promise.all([
      adminRequest(`/test-connects/${encodeURIComponent(code)}`, { signal }),
      adminRequest('/test-accounts', { signal }),
    ]).then(([found, { test_accounts: list }]) => {
      if (signal.aborted) return;
      setAccounts(list);
      setAccountId(list[0]?.id || '');
      setAsk(found);
      if (found.allowed) setAnswer('allowed');
    }).catch((err) => {
      if (signal.aborted) return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    });
    return () => controller.abort();
  }, [code, onAccessLost]);

  const respond = async (allow) => {
    setSending(allow ? 'allow' : 'deny'); setError('');
    try {
      await adminRequest(`/test-connects/${encodeURIComponent(code)}`, {
        method: 'POST',
        body: { allow, ...(allow && !ask.pool && accountId && ask.accounts.length === 0 ? { test_account_id: accountId } : {}) },
      });
      setAnswer(allow ? 'allowed' : 'denied');
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally {
      setSending('');
    }
  };

  const manage = <Link className="admin-action-link" to="/admin?section=testers">Test accounts</Link>;

  if (answer) return <section className="admin-connect" role="status">
    <h1>{answer === 'allowed' ? 'Allowed' : 'Not allowed'}</h1>
    <p>{answer === 'allowed'
      ? `${ask.name} is connecting. You can go back to your agent.`
      : `${ask.name} did not get access.`}</p>
    {manage}
  </section>;

  if (!ask) return <section className="admin-connect">
    <h1>{error ? 'Can’t connect' : 'Connect an agent'}</h1>
    {error ? <><p role="alert">{error}</p>{manage}</> : <Loading label="Loading" />}
  </section>;

  const isPool = Boolean(ask.pool);
  const named = isPool ? [] : ask.accounts;
  const chosen = named.length > 0 ? named : [accounts.find(({ id }) => id === accountId)];
  const limited = chosen.filter((account) => account && !account.opens_everything);
  return <section className="admin-connect" aria-busy={Boolean(sending)}>
    <h1>{isPool ? `Allow “${ask.name}” to manage fungible test accounts?` : `Allow “${ask.name}”?`}</h1>
    <p>Your agent should show this code.</p>
    <output className="admin-connect-code" aria-label="Code">{ask.code}</output>
    <ul className="admin-connect-rules">
      {isPool ? <>
        <Rule allowed>Create, reuse and sign into up to 20 isolated test accounts</Rule>
        <Rule allowed>Read all your Fridge files (read-only)</Rule>
        <Rule>Change your files, use your real account or become an admin</Rule>
      </> : <>
        {limited.length < chosen.length && <Rule allowed>Read all your Fridge files, including future ones</Rule>}
        {limited.length > 0 && <Rule allowed>Read only the Fridge files you chose for {limited.map(({ label }) => label).join(', ')}</Rule>}
        <Rule allowed>{named.length > 1 ? `Use your apps as ${named.length} test accounts` : 'Use your apps as a test account'}</Rule>
        <Rule>Change your files, use your account or become an admin</Rule>
      </>}
    </ul>
    {!isPool && named.length > 0 && <div className="admin-connect-account">
      Signs in as
      <ul>{named.map(({ label, is_new: isNew }) => <li key={label}><strong>{label}</strong> <span className="admin-muted">{isNew ? 'New' : 'Existing'}</span></li>)}</ul>
    </div>}
    {!isPool && named.length === 0 && accounts.length > 1 && <label className="admin-connect-account">
      Signs in as
      <select className="admin-select" value={accountId} disabled={Boolean(sending)} onChange={(event) => setAccountId(event.target.value)}>
        {accounts.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
      </select>
    </label>}
    {error && <><p className="admin-error" role="alert">{error}</p>{manage}</>}
    <div className="admin-connect-actions">
      <Button data-agent-confirm={isPool ? `Let ${ask.name} manage fungible test accounts` : `Let ${ask.name} sign in as a test account`} disabled={Boolean(sending)} onClick={() => respond(true)}>
        {sending === 'allow' ? 'Allowing…' : 'Allow'}
      </Button>
      <Button variant="outline" disabled={Boolean(sending)} onClick={() => respond(false)}>
        {sending === 'deny' ? 'Saving…' : 'Don’t allow'}
      </Button>
    </div>
    <p className="admin-muted">Only allow this if you just asked an agent to connect. Disconnect it any time.</p>
  </section>;
}
