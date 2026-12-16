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

function Machine({ node, onRevoked }) {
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
    <p>Machines you approve keep your sealed freezer in your Google Drive. Run <code>fridge enroll</code> on a machine to add it.</p>
    {notice && <p role="status" className="cc-account-muted">{notice}</p>}
    {pending.length > 0 && <>
      <h3 className="cc-fridge-subheading">Waiting for your approval</h3>
      <ul className="cc-account-connections">
        {pending.map((enrollment) => <Approval key={enrollment.enrollment_id} enrollment={enrollment} onDecided={decided} />)}
      </ul>
    </>}
    {error && <p className="cc-notice cc-notice--error" role="alert">{error} <button type="button" className="cc-button cc-button--ghost" onClick={loadNodes}>Retry</button></p>}
    {nodes === null ? !error && <p role="status" className="cc-account-muted">Loading machines…</p>
      : nodes.length === 0 ? <p className="cc-account-muted">No machines yet.</p>
        : <ul className="cc-account-connections">
          {nodes.map((node) => <Machine key={node.node_id} node={node}
            onRevoked={(id) => setNodes((current) => current.filter((item) => item.node_id !== id))} />)}
        </ul>}
  </section>;
}
