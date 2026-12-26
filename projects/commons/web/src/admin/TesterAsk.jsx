import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes } from '../fridge/fridgeContent.js';
import { adminRequest } from './api.js';
import { Loading, RequestError } from './AdminControls.jsx';

// The agent names a game or an app; the arcade, app and own rows carry that name after their slash.
const wanted = (rows, name) => rows.find((row) => !row.ownCopy && (row.id === name || row.id.endsWith(`/${name}`)));

export default function TesterAsk({ id, rows, fridgeReady, fridgeError, onRetry, onDone, onAccessLost }) {
  const [ask, setAsk] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState('');
  const path = `/test-accounts/asks/${encodeURIComponent(id)}`;

  const failed = useCallback((err) => {
    if (err.status === 401 || err.status === 403) onAccessLost(err.status);
    else setError(err.message);
  }, [onAccessLost]);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest(path, { signal: controller.signal })
      .then((found) => { if (!controller.signal.aborted) setAsk(found); })
      .catch((err) => { if (!controller.signal.aborted) failed(err); });
    return () => controller.abort();
  }, [path, failed]);

  const found = (ask?.share || []).map((name) => [name, wanted(rows, name)]);
  const shared = found.map(([, row]) => row).filter(Boolean);
  const missing = found.filter(([, row]) => !row).map(([name]) => name);

  const approve = async () => {
    setBusy(true); setError('');
    try {
      const { test_accounts: accounts } = await adminRequest(`${path}/approve`, { method: 'POST' });
      setAsk((now) => ({ ...now, state: 'approved' }));
      if (shared.length > 0) {
        const libraryIds = shared.flatMap((row) => row.newest);
        await Promise.all(accounts.map((account) => commonsRequest('/fridge/grants', {
          method: 'PUT',
          body: { grantee_user_id: account.test_user_id, shared: true, library_ids: libraryIds },
        })));
      }
      setAnswer('approved');
    } catch (err) { failed(err); } finally { setBusy(false); onDone(); }
  };

  const refuse = async () => {
    setBusy(true); setError('');
    try {
      await adminRequest(`${path}/refuse`, { method: 'POST' });
      setAsk((now) => ({ ...now, state: 'refused' }));
      setAnswer('refused');
    } catch (err) { failed(err); } finally { setBusy(false); }
  };

  if (!ask) {
    return (
      <section className="admin-role-confirm" aria-label="Request from an agent">
        {error ? <RequestError error={error} /> : <Loading label="Loading the request" />}
      </section>
    );
  }
  const count = ask.accounts.length;
  const approved = ask.state === 'approved';
  const blocked = busy || (ask.share.length > 0 && !fridgeReady);
  return (
    <section className="admin-role-confirm admin-tester-ask" aria-label="Request from an agent" aria-busy={busy}>
      <h3>An agent asks for {count === 1 ? 'a test account' : `${count} test accounts`}</h3>
      <p>
        <strong>{ask.accounts.join(', ')}</strong>
        {shared.length > 0 && <> with read-only access to <strong>{shared.map((row) => `${row.title} (${formatBytes(row.bytes)})`).join(', ')}</strong></>}
      </p>
      {shared.filter((row) => row.note).map((row) => <p key={row.id}>{row.title}: {row.note}</p>)}
      {fridgeReady && missing.length > 0 && <p className="admin-muted">Not in your Fridge, so not shared: {missing.join(', ')}</p>}
      <p className="admin-muted">
        From {ask.device}, code <strong>{ask.code}</strong>. Anyone can make such a link, so approve only if your own agent gave you this code.
      </p>
      {ask.share.length > 0 && fridgeError && <RequestError error={`Could not load your Fridge: ${fridgeError}`} onRetry={onRetry} />}
      {error && <p role="alert">{approved ? `The accounts are made, but sharing failed: ${error}` : error}</p>}
      {answer === 'approved' && <p role="status">Approved. The agent picks up its keys, and you can close this page.</p>}
      {answer === 'refused' && <p role="status">Refused. Nothing was made.</p>}
      {!answer && approved && !error && <p role="status">Already approved.</p>}
      {!answer && ask.state !== 'refused' && (!approved || shared.length > 0) && (
        <div className="admin-controls">
          <Button data-agent-confirm={`Approve test accounts ${ask.accounts.join(', ')}`} disabled={blocked} onClick={approve}>
            {busy ? 'Working…' : approved ? 'Share again' : 'Approve'}
          </Button>
          {!approved && <Button variant="outline" disabled={busy} onClick={refuse}>Refuse</Button>}
        </div>
      )}
    </section>
  );
}
