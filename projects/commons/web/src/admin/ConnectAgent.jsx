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
        body: { allow, ...(allow && accountId && ask.accounts.length === 0 ? { test_account_id: accountId } : {}) },
      });
      setAnswer(allow ? 'allowed' : 'denied');
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally {
      setSending('');
    }
  };

  const manage = <Link className="admin-action-link" to="/admin?section=testers">See test accounts</Link>;

  if (answer) return <section className="admin-connect" role="status">
    <h1>{answer === 'allowed' ? 'Allowed' : 'Not allowed'}</h1>
    <p>{answer === 'allowed'
      ? `${ask.name} will finish connecting in a few seconds. You can go back to your agent.`
      : `${ask.name} did not get access.`}</p>
    {manage}
  </section>;

  if (!ask) return <section className="admin-connect">
    <h1>{error ? 'Nothing to allow' : 'Connect an agent'}</h1>
    {error ? <><p role="alert">{error}</p>{manage}</> : <Loading label="Finding the request" />}
  </section>;

  const named = ask.accounts.map((label) => ({
    label, held: accounts.find((entry) => entry.label.toLowerCase() === label.toLowerCase()),
  }));
  const chosen = named.length > 0 ? named.map(({ held }) => held) : [accounts.find(({ id }) => id === accountId)];
  const limited = chosen.filter((account) => account && !account.opens_everything);
  return <section className="admin-connect" aria-busy={Boolean(sending)}>
    <h1>Let “{ask.name}” in?</h1>
    <p>Your agent should show this same code.</p>
    <output className="admin-connect-code" aria-label="Code">{ask.code}</output>
    <ul className="admin-connect-rules">
      {limited.length < chosen.length && <Rule allowed>Open everything in your Fridge, including things you add later</Rule>}
      {limited.length > 0 && <Rule allowed>Open only the Fridge files you chose for {limited.map(({ label }) => label).join(', ')}</Rule>}
      <Rule allowed>{named.length > 1 ? `Use your apps as ${named.length} separate people` : 'Use Sprout and your other apps as its own person'}</Rule>
      <Rule>Change your files, use your account or become an admin</Rule>
    </ul>
    {named.length > 0 && <div className="admin-connect-account">
      Signs in as
      <ul>{named.map(({ label, held }) => <li key={label}><strong>{label}</strong> <span className="admin-muted">{held ? 'Already yours' : 'New test account'}</span></li>)}</ul>
    </div>}
    {named.length === 0 && accounts.length > 1 && <label className="admin-connect-account">
      Signs in as
      <select className="admin-select" value={accountId} disabled={Boolean(sending)} onChange={(event) => setAccountId(event.target.value)}>
        {accounts.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
      </select>
    </label>}
    {error && <><p className="admin-error" role="alert">{error}</p>{manage}</>}
    <div className="admin-connect-actions">
      <Button data-agent-confirm={`Let ${ask.name} sign in as a test account`} disabled={Boolean(sending)} onClick={() => respond(true)}>
        {sending === 'allow' ? 'Allowing…' : 'Allow'}
      </Button>
      <Button variant="outline" disabled={Boolean(sending)} onClick={() => respond(false)}>
        {sending === 'deny' ? 'Saving…' : 'Don’t allow'}
      </Button>
    </div>
    <p className="admin-muted">Only allow this if you just asked an agent to connect. You can disconnect it any time.</p>
  </section>;
}
