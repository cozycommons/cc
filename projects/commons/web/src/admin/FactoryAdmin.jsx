import { useEffect, useState } from 'react';
import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from '@/components/ui';
import { Loading } from './AdminControls.jsx';
import { adminRequest } from './api.js';

const label = (name) => name.replaceAll('_', ' ');

export default function FactoryAdmin({ onAccessLost }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [connectionId, setConnectionId] = useState('');
  const [connection, setConnection] = useState(null);
  const [grant, setGrant] = useState('');
  const [operation, setOperation] = useState('people_search');
  const [values, setValues] = useState({});
  const [result, setResult] = useState(null);
  const [proposalJson, setProposalJson] = useState('');
  const [proposal, setProposal] = useState(null);
  const [confirm, setConfirm] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest('/factory', { signal: controller.signal }).then(setData).catch((err) => {
      if (controller.signal.aborted) return;
      if ([401, 403].includes(err.status)) onAccessLost(err.status);
      else setError(err.message);
    });
    return () => controller.abort();
  }, [onAccessLost]);

  async function perform(action, refresh = true) {
    setBusy(true); setError('');
    try {
      await action();
      if (refresh) setData(await adminRequest('/factory'));
    } catch (err) {
      if ([401, 403].includes(err.status)) onAccessLost(err.status);
      else setError(err.message);
    } finally { setBusy(false); }
  }

  const spec = data?.operations[operation];
  const pathKeys = spec ? [...spec.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]) : [];
  const active = data?.grants.filter((item) => !item.revoked_at) ?? [];
  const selected = active.find((item) => item.id === grant) ?? active[0];
  const update = (name, value) => setValues((current) => ({ ...current, [name]: value }));

  function reviewProposal(event) {
    event.preventDefault();
    setProposal(null); setError('');
    try {
      const parsed = JSON.parse(proposalJson);
      const entry = parsed?.proposal ?? parsed;
      if (!entry || Object.keys(entry).length !== 3 || !Object.hasOwn(data.operations, entry.operation)
          || !active.some((item) => item.id === entry.grant_id)
          || !entry.arguments || Array.isArray(entry.arguments) || typeof entry.arguments !== 'object') throw new Error();
      setProposal(entry);
    } catch {
      setError('Paste a Factory proposal for a known operation and an active grant.');
    }
  }

  function submit(event) {
    event.preventDefault();
    if (!selected || !spec) return;
    const args = Object.fromEntries([...pathKeys, ...spec.query].filter((name) => values[name]).map((name) => [name, values[name]]));
    try {
      if (spec.body) {
        args.body = JSON.parse(values.body || '{}');
        if (!args.body || Array.isArray(args.body) || typeof args.body !== 'object') throw new Error();
      }
    } catch {
      setError('Enter a JSON object for the operation body.');
      return;
    }
    void perform(async () => setResult(await adminRequest('/factory/requests', {
      method: 'POST', body: { grant_id: selected.id, operation, arguments: args },
    })));
  }

  return <section className="admin-panel admin-card" aria-busy={busy}>
    <header><h2>Factory Admin</h2></header>
    <p className="admin-muted">Use a dedicated Factory OAuth connection. No access is granted by default.</p>
    {error && <p className="admin-error" role="alert">{error}</p>}
    {!data && !error && <Loading label="Loading Factory Admin" />}
    {data && <>
      <form className="admin-controls" onSubmit={(event) => {
        event.preventDefault();
        void perform(async () => setConnection(await adminRequest(`/factory/connections/${encodeURIComponent(connectionId.trim())}`)), false);
      }}>
        <label>Connection ID<Input value={connectionId} maxLength={36} required onChange={(event) => { setConnectionId(event.target.value); setConnection(null); }} /></label>
        <Button type="submit" variant="outline" disabled={busy}>Review connection</Button>
      </form>
      {connection && <div className="admin-role-confirm">
        <p>Grant access to account <code className="break-all">{connection.user_id}</code> via <strong>{connection.client_name || 'OAuth connection'}</strong> ({connection.redirect_host || 'no redirect host listed'})? Verify that it is the dedicated installation.</p>
        <Button type="button" data-agent-confirm="Grant this exact OAuth connection Factory admin access" disabled={busy} onClick={() => void perform(async () => {
          const entry = await adminRequest('/factory/grants', { method: 'POST', body: { connection_id: connection.id } });
          setGrant(entry.id); setConnection(null); setConnectionId('');
        })}>Grant connection</Button>
      </div>}
      {active.length > 0 && <>
        <form className="flex flex-col gap-3" onSubmit={reviewProposal}>
          <h3>Review a Factory proposal</h3>
          <label>Proposal (JSON)<Textarea maxLength={100000} required rows={5} value={proposalJson} onChange={(event) => {
            setProposalJson(event.target.value); setProposal(null);
          }} /></label>
          <div><Button type="submit" variant="outline" disabled={busy}>Review proposal</Button></div>
        </form>
        {proposal && <div className="admin-role-confirm">
          <p><strong>{label(proposal.operation)}</strong> for connection <code className="break-all">{active.find((item) => item.id === proposal.grant_id)?.connection_id}</code>.</p>
          <pre className="whitespace-pre-wrap break-all">{JSON.stringify(proposal.arguments, null, 2)}</pre>
          <Button type="button" disabled={busy} data-agent-confirm="Authorize the exact Factory proposal shown" onClick={() => void perform(async () => {
            setResult(await adminRequest('/factory/requests', { method: 'POST', body: proposal }));
            setProposal(null); setProposalJson('');
          })}>{data.operations[proposal.operation].sensitive ? 'Queue proposal for confirmation' : 'Run proposed operation'}</Button>
        </div>}
      </>}
      {active.length > 0 && <details className="admin-disclosure"><summary>Request an operation</summary><form className="flex flex-col gap-3" onSubmit={submit}>
        <Select value={selected.id} onValueChange={setGrant}>
          <SelectTrigger aria-label="Factory grant"><SelectValue /></SelectTrigger>
          <SelectContent>{active.map((item) => <SelectItem key={item.id} value={item.id}>{item.connection_id}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={operation} onValueChange={(name) => { setOperation(name); setValues({}); }}>
          <SelectTrigger aria-label="Operation"><SelectValue /></SelectTrigger>
          <SelectContent>{Object.keys(data.operations).map((name) => <SelectItem key={name} value={name}>{label(name)}</SelectItem>)}</SelectContent>
        </Select>
        {[...pathKeys, ...spec.query].map((name) => <label key={name}>{label(name)}<Input value={values[name] ?? ''} required={pathKeys.includes(name)} onChange={(event) => update(name, event.target.value)} /></label>)}
        {spec.body && <label>Operation body (JSON)<Textarea maxLength={64000} rows={5} value={values.body ?? ''} onChange={(event) => update('body', event.target.value)} /></label>}
        <div><Button type="submit" disabled={busy} data-agent-confirm="Authorize the exact Factory admin operation shown">{spec.sensitive ? 'Queue for confirmation' : 'Run requested operation'}</Button></div>
      </form></details>}
      {result && <p role="status">Request <code className="break-all">{result.id}</code>: {result.outcome ? `HTTP ${result.outcome}` : 'awaiting confirmation'}. Give this ID to the dedicated Factory workflow.</p>}
      <h3>Recent requests</h3>
      {data.requests.length === 0 ? <p className="admin-muted">No requests yet.</p> : data.requests.map((entry) => <details key={entry.id} className="admin-disclosure">
        <summary>{label(entry.operation)} — {entry.outcome ? `HTTP ${entry.outcome}` : entry.approved_at ? 'claimed' : 'pending'}</summary>
        <p className="break-all">Request <code>{entry.id}</code> · Requested by <code>{entry.requested_by}</code>{entry.approved_by && <> · Approved by <code>{entry.approved_by}</code></>}</p>
        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(entry.arguments, null, 2)}</pre>
        {!entry.approved_at && data.operations[entry.operation]?.sensitive && Date.parse(entry.expires_at) > Date.now() && active.some((item) => item.id === entry.grant_id) && <Button type="button" disabled={busy}
          data-agent-confirm="Approve and execute the exact Factory admin request shown"
          onClick={() => void perform(async () => setResult(await adminRequest(`/factory/requests/${entry.id}/approve`, { method: 'POST' })))}>Approve and execute</Button>}
      </details>)}
      {active.map((item) => <div key={item.id} className="admin-controls">
        <code className="break-all">{item.connection_id}</code>
        {confirm === item.id ? <><Button type="button" variant="destructive" disabled={busy} data-agent-confirm="Revoke the exact Factory OAuth grant shown"
          onClick={() => void perform(async () => { await adminRequest(`/factory/grants/${item.id}`, { method: 'DELETE' }); setConfirm(null); })}>Confirm revocation</Button>
        <Button type="button" variant="outline" onClick={() => setConfirm(null)}>Cancel</Button></> : <Button type="button" variant="outline" onClick={() => setConfirm(item.id)}>Revoke grant</Button>}
      </div>)}
    </>}
  </section>;
}
