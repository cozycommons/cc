import React, { useCallback, useEffect, useState } from 'react';
import { commonsRequest } from '../components/commonsIdentity.js';

const REMEMBERED = 'cozy-fridge-enrollments';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLATFORMS = { windows: 'Windows', darwin: 'macOS', linux: 'Linux' };
const PROBLEMS = {
  expired: 'This request expired. Run fridge enroll on the machine again.',
  conflict: 'This machine was already approved or denied.',
  not_found: 'This request no longer exists.',
  unauthenticated: 'Sign in again to manage your machines.',
  forbidden: 'Sign in with Google to manage your machines.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
};

const problem = (err) => PROBLEMS[err?.code] || (err?.code ? `Something went wrong (${err.code}). Try again.` : err?.message || 'Something went wrong. Try again.');
const seen = (value) => (value ? new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

function remembered() {
  try {
    const ids = JSON.parse(window.localStorage.getItem(REMEMBERED) || '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && UUID.test(id)) : [];
  } catch {
    return [];
  }
}

function remember(ids) {
  try {
    window.localStorage.setItem(REMEMBERED, JSON.stringify(ids));
    return true;
  } catch {
    return false;
  }
}

function Approval({ enrollment, onDecided }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const decide = async (action) => {
    setBusy(action); setError('');
    try {
      await commonsRequest(`/fridge/enrollments/${enrollment.enrollment_id}/${action}`, { method: 'POST', body: {} });
      onDecided(enrollment.enrollment_id, action);
    } catch (err) {
      setError(problem(err));
      setBusy('');
    }
  };
  return <li className="cc-account-connection cc-fridge-approval">
    <div>
      <strong>{enrollment.name}</strong><span className="cc-account-muted"> · {PLATFORMS[enrollment.platform]}</span>
      <p className="cc-account-muted">Fingerprint</p>
      <p className="cc-fridge-fingerprint" aria-label="Machine fingerprint">{enrollment.fingerprint}</p>
      <p className="cc-account-muted">Approve only a machine you are setting up right now, and only if this fingerprint matches
        the one <code>fridge enroll</code> printed on it. An approved machine can read everything in your freezer.</p>
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    <div className="cc-account-confirm">
      <button type="button" className="cc-button cc-button--primary" data-agent-confirm disabled={busy !== ''} onClick={() => decide('approve')}>
        {busy === 'approve' ? 'Approving…' : `Approve ${enrollment.name}`}</button>
      <button type="button" className="cc-button cc-button--ghost" disabled={busy !== ''} onClick={() => decide('deny')}>
        {busy === 'deny' ? 'Denying…' : 'Deny'}</button>
    </div>
  </li>;
}

const WITNESSES = { tailnet_owner: 'your tailnet login' };

function approval(node, names) {
  if (!node.approved_by_node_id) return '';
  const by = names[node.approved_by_node_id] || 'another of your machines';
  return `Approved by ${by}${node.approval_witness ? ` via ${WITNESSES[node.approval_witness] || node.approval_witness}` : ''}`;
}

const HOURS_PER_DAY = 24;
const DEFAULT_TTL_HOURS = 168;
const days = (hours) => Math.round((hours / HOURS_PER_DAY) * 100) / 100;

function Settings() {
  const [settings, setSettings] = useState(null);
  const [ttl, setTtl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const show = (loaded) => {
    const next = { auto_approve_tailnet: loaded?.auto_approve_tailnet !== false, cache_ttl_hours: loaded?.cache_ttl_hours ?? DEFAULT_TTL_HOURS };
    setSettings(next); setTtl(String(days(next.cache_ttl_hours)));
  };
  useEffect(() => { commonsRequest('/fridge/settings').then(show, (err) => setError(problem(err))); }, []);
  const save = async (changes, message) => {
    setBusy(true); setError(''); setSaved('');
    try {
      const next = await commonsRequest('/fridge/settings', { method: 'PUT', body: { ...settings, ...changes } });
      show(next); setSaved(message);
    } catch (err) { setError(problem(err)); }
    setBusy(false);
  };
  const hours = Math.round(Number(ttl) * HOURS_PER_DAY);
  const validTtl = ttl.trim() !== '' && Number.isFinite(hours) && hours >= 1 && hours <= 720;
  if (!settings) return error ? <p className="cc-notice cc-notice--error" role="alert">{error}</p> : null;
  return <>
    <h3 className="cc-fridge-subheading">Settings</h3>
    <label className="cc-fridge-setting">
      <input type="checkbox" checked={settings.auto_approve_tailnet} disabled={busy}
        onChange={(event) => save({ auto_approve_tailnet: event.target.checked }, event.target.checked ? 'Your machines approve new ones on your tailnet.' : 'New machines need your approval here.')} />
      {' '}Let my machines approve new machines on my own tailnet
    </label>
    <p className="cc-account-muted">A machine already in your fridge approves a new one only when both are signed in to the same Tailscale account.</p>
    <form className="cc-fridge-setting" onSubmit={(event) => { event.preventDefault(); if (validTtl) save({ cache_ttl_hours: hours }, 'Saved.'); }}>
      <label htmlFor="fridge-cache-ttl">Keep opened files in the hot cache for (days)</label>{' '}
      <input id="fridge-cache-ttl" type="number" min="0.05" max="30" step="any" inputMode="decimal" value={ttl} disabled={busy} onChange={(event) => setTtl(event.target.value)} />{' '}
      <button type="submit" className="cc-button cc-button--secondary" disabled={busy || !validTtl || hours === settings.cache_ttl_hours}>Save</button>
      {!validTtl && <p className="cc-account-muted">Choose between 1 hour and 30 days.</p>}
    </form>
    {saved && <p role="status" className="cc-account-muted">{saved}</p>}
    {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
  </>;
}

function Machine({ node, names, onRevoked }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const revoke = async () => {
    setBusy(true); setError('');
    try {
      await commonsRequest(`/fridge/nodes/${node.node_id}/revoke`, { method: 'POST', body: {} });
      onRevoked(node.node_id);
    } catch (err) {
      setError(problem(err));
      setBusy(false);
    }
  };
  return <li className="cc-account-connection">
    <div>
      <strong>{node.name}</strong><span className="cc-account-muted"> · {PLATFORMS[node.platform]}{node.has_drive ? ' · Holds Drive' : ''}</span>
      <p className="cc-account-muted"><span className="cc-fridge-fingerprint">{node.fingerprint}</span>
        {' · '}{node.last_seen_at ? `Last seen ${seen(node.last_seen_at)}` : 'Not seen yet'}</p>
      {node.approved_by_node_id && <p className="cc-account-muted">{approval(node, names)}</p>}
      {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
    </div>
    {confirming
      ? <div className="cc-account-confirm" role="group" aria-label={`Revoke ${node.name}?`}>
        <button type="button" className="cc-button cc-button--destructive" data-agent-confirm disabled={busy} onClick={revoke}>
          {busy ? 'Revoking…' : `Revoke ${node.name}`}</button>
        <button type="button" className="cc-button cc-button--ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
      </div>
      : <button type="button" className="cc-button cc-button--secondary" onClick={() => setConfirming(true)}>Revoke</button>}
  </li>;
}

export default function Fridge({ search }) {
  const requested = new URLSearchParams(search || '').get('enrollment');
  const [nodes, setNodes] = useState(null);
  const [pending, setPending] = useState([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const loadNodes = useCallback(async () => {
    setError('');
    try { setNodes((await commonsRequest('/fridge/nodes')).nodes); } catch (err) { setError(problem(err)); }
  }, []);
  const load = useCallback(async () => {
    const ids = [...new Set([...(requested && UUID.test(requested) ? [requested] : []), ...remembered()])];
    const looked = await Promise.all(ids.map((id) => commonsRequest(`/fridge/enrollments/${id}`)
      .catch((err) => (id === requested ? { enrollment_id: id, state: err?.code || 'error' } : null))));
    const open = looked.filter((item) => item?.state === 'pending');
    remember(open.map((item) => item.enrollment_id));
    setPending(open);
    const lost = looked.find((item) => item?.enrollment_id === requested && item.state !== 'pending');
    if (lost) setNotice(lost.state === 'approved' ? 'That machine is approved.' : problem({ code: lost.state === 'denied' ? 'conflict' : lost.state }));
    await loadNodes();
  }, [requested, loadNodes]);
  useEffect(() => { load(); }, [load]);

  const decided = (id, action) => {
    setPending((current) => current.filter((item) => item.enrollment_id !== id));
    remember(remembered().filter((item) => item !== id));
    setNotice(action === 'approve' ? 'Approved. The machine finishes setting up on its own.' : 'Denied.');
    if (action === 'approve') loadNodes();
  };

  return <section aria-labelledby="fridge-heading" id="fridge" className="cc-account-section">
    <h2 id="fridge-heading">Cozy Fridge machines</h2>
    <p>Machines you approve keep your encrypted freezer in your Google Drive. Run <code>fridge enroll</code> on a machine to add it.</p>
    {notice && <p role="status" className="cc-account-muted">{notice}</p>}
    {pending.length > 0 && <>
      <h3 className="cc-fridge-subheading">Waiting for your approval</h3>
      <ul className="cc-account-connections">
        {pending.map((enrollment) => <Approval key={enrollment.enrollment_id} enrollment={enrollment} onDecided={decided} />)}
      </ul>
    </>}
    {error && <p className="cc-notice cc-notice--error" role="alert">{error} <button type="button" className="cc-button cc-button--ghost" onClick={loadNodes}>Retry</button></p>}
    <p className="cc-account-muted"><a href="/fridge">Open your library</a></p>
    {nodes === null ? !error && <p role="status" className="cc-account-muted">Loading machines…</p>
      : nodes.length === 0 ? <p className="cc-account-muted">No machines yet.</p>
        : <ul className="cc-account-connections">
          {nodes.map((node) => <Machine key={node.node_id} node={node} names={Object.fromEntries(nodes.map((item) => [item.node_id, item.name]))}
            onRevoked={(id) => setNodes((current) => current.filter((item) => item.node_id !== id))} />)}
        </ul>}
    <Settings />
  </section>;
}
