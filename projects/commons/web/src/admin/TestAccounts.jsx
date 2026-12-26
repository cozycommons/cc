import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Badge, Button, Input } from '@/components/ui';
import { Switch } from '@/components/ui/switch';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes } from '../fridge/fridgeContent.js';
import { SECTIONS, rowState, shareRows } from '../fridge/sharing.js';
import { adminRequest } from './api.js';
import { Loading, RequestError } from './AdminControls.jsx';
import TesterAsk from './TesterAsk.jsx';

const TARGETS = [
  { id: 'sprout', label: 'Sprout (sprout.cozycommons.dev)' },
  { id: 'commons', label: 'Cozy Commons (cozycommons.dev)' },
  { id: 'workout', label: 'Workout (workout.cozycommons.dev)' },
  { id: 'chefs', label: 'Cozy Chefs (chefs.cozycommons.dev)' },
];

const formatWhen = (value) => (value ? new Date(value).toLocaleString([], {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
}) : 'Never used');

function ReadOnlyRow({ row, grantsMap, busy, onToggle }) {
  const { state } = rowState(row, grantsMap);
  const titleId = useId();
  const details = [
    formatBytes(row.bytes),
    row.older > 0 && `${row.older} older ${row.older === 1 ? 'copy' : 'copies'} not included`,
  ].filter(Boolean).join(' · ');

  return (
    <li className="admin-tester-share-row">
      <div>
        <strong id={titleId}>{row.title}</strong>
        <span className="admin-user-email">{details}</span>
        {row.note && <span className="admin-user-email">{row.note}</span>}
      </div>
      {row.ownCopy && state === 'off' ? (
        <Badge variant="muted">Can’t be shared</Badge>
      ) : (
        <Switch
          checked={state === 'on'}
          disabled={busy || (row.ownCopy && state !== 'on')}
          aria-labelledby={titleId}
          onCheckedChange={(on) => onToggle(on, on ? row.newest : row.all, row.title)}
        />
      )}
    </li>
  );
}

function TesterCard({
  account,
  rows,
  grantsMap,
  fridgeReady,
  fridgeError,
  busy,
  onShareChange,
  onSignInLink,
  onRotateKey,
  onRevokeKey,
  onDelete,
}) {
  const [target, setTarget] = useState('sprout');
  const [linkResult, setLinkResult] = useState(null);
  const [linkCopied, setLinkCopied] = useState('');
  const [confirming, setConfirming] = useState('');

  const handleGetLink = async () => {
    setLinkCopied('');
    const issued = await onSignInLink(account.id, target);
    if (issued) setLinkResult(issued);
  };

  const copyLink = async () => {
    if (!linkResult?.sign_in_url) return;
    try {
      await navigator.clipboard.writeText(linkResult.sign_in_url);
      setLinkCopied('Copied');
    } catch {
      setLinkCopied('Select the link and copy it.');
    }
  };

  const sharedCount = grantsMap.size;

  return (
    <article className="admin-panel admin-tester-card" aria-label={account.label}>
      <header className="admin-tester-header">
        <div>
          <h3>{account.label}</h3>
          <p className="admin-muted">
            {account.username ? `@${account.username} · ` : ''}
            ID <code>{account.test_user_id}</code>
          </p>
        </div>
        <div className="admin-row-actions">
          <Badge variant="muted">Read-only tester</Badge>
          {account.has_active_key ? (
            <Badge variant="accent">Key {account.key_prefix}…</Badge>
          ) : (
            <Badge variant="muted">No agent key</Badge>
          )}
        </div>
      </header>

      <p className="admin-muted">
        Last used: {formatWhen(account.last_used_at)} · Shared Fridge libraries: {sharedCount}
      </p>

      <div className="admin-subpanel">
        <h4>Sign in as this test account</h4>
        <div className="admin-controls">
          <label>
            Destination
            <select
              className="admin-select"
              value={target}
              disabled={busy}
              onChange={(event) => setTarget(event.target.value)}
            >
              {TARGETS.map((entry) => (
                <option key={entry.id} value={entry.id}>{entry.label}</option>
              ))}
            </select>
          </label>
          <Button variant="outline" disabled={busy} onClick={handleGetLink}>
            Get one-time sign-in link
          </Button>
        </div>

        {linkResult && (
          <div className="admin-tester-secret" role="region" aria-label="Generated sign-in link">
            <p className="admin-muted">
              Single-use link for <strong>{linkResult.target_host}</strong> (expires in {Math.round(linkResult.expires_in_seconds / 60)} min).
              {linkResult.target_host === window.location.host && ' Open in a private window or agent browser so it does not replace your own sign-in.'}
            </p>
            <div className="admin-controls">
              <Input
                readOnly
                data-agent-secret="One-time test account sign-in link"
                aria-label="One-time sign-in link"
                value={linkResult.sign_in_url}
                onFocus={(event) => event.target.select()}
              />
              <Button variant="outline" onClick={copyLink}>
                {linkCopied === 'Copied' ? 'Copied' : 'Copy link'}
              </Button>
              {linkResult.target_host !== window.location.host && (
                <a
                  className="admin-action-link"
                  href={linkResult.sign_in_url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open ↗
                </a>
              )}
              <Button variant="outline" onClick={() => setLinkResult(null)}>Hide</Button>
            </div>
            {linkCopied && linkCopied !== 'Copied' && <p role="status" className="admin-muted">{linkCopied}</p>}
          </div>
        )}
      </div>

      <details className="admin-disclosure" open={sharedCount === 0}>
        <summary>Read-only Fridge access ({sharedCount} shared)</summary>
        {!fridgeReady ? (
          <p className="admin-muted">{fridgeError ? `Could not load your Fridge: ${fridgeError}` : 'Loading your Fridge libraries…'}</p>
        ) : rows.length === 0 ? (
          <p className="admin-muted">You have no published Fridge libraries yet.</p>
        ) : (
          <div className="admin-tester-shares">
            <p className="admin-muted">
              Turn on what {account.label} can open. It can watch, listen and play, but can never change your files or touch your account.
            </p>
            {SECTIONS.map(([key, title]) => {
              const inSection = rows.filter((row) => row.section === key);
              if (inSection.length === 0) return null;
              return (
                <section key={key} aria-label={title}>
                  <h5>{title}</h5>
                  <ul className="admin-tester-share-list">
                    {inSection.map((row) => (
                      <ReadOnlyRow
                        key={row.id}
                        row={row}
                        grantsMap={grantsMap}
                        busy={busy}
                        onToggle={(on, ids, label) => onShareChange(account, on, ids, label)}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
            {sharedCount > 0 && (
              <div className="admin-controls">
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => onShareChange(account, false, null, 'all files')}
                >
                  Remove all Fridge access
                </Button>
              </div>
            )}
          </div>
        )}
      </details>

      <div className="admin-subpanel">
        <div className="admin-row-actions">
          {confirming === 'rotate' ? (
            <div className="admin-role-confirm" role="region" aria-label={`Rotate key for ${account.label}`}>
              <p>Replace the agent key for <strong>{account.label}</strong>? The old key stops working immediately.</p>
              <div className="admin-controls">
                <Button
                  data-agent-confirm={`Rotate agent key for ${account.label}`}
                  disabled={busy}
                  onClick={async () => { await onRotateKey(account); setConfirming(''); }}
                >
                  Confirm rotate key
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => setConfirming('')}>Cancel</Button>
              </div>
            </div>
          ) : confirming === 'revoke' ? (
            <div className="admin-role-confirm" role="region" aria-label={`Revoke key for ${account.label}`}>
              <p>Revoke the agent key for <strong>{account.label}</strong>? Agents using it will no longer be able to sign in.</p>
              <div className="admin-controls">
                <Button
                  data-agent-confirm={`Revoke agent key for ${account.label}`}
                  disabled={busy}
                  onClick={async () => { await onRevokeKey(account); setConfirming(''); }}
                >
                  Confirm revoke key
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => setConfirming('')}>Cancel</Button>
              </div>
            </div>
          ) : confirming === 'delete' ? (
            <div className="admin-role-confirm" role="region" aria-label={`Delete ${account.label}`}>
              <p>Delete <strong>{account.label}</strong>? Its agent key, active sessions, and read-only Fridge shares will be revoked immediately.</p>
              <div className="admin-controls">
                <Button
                  data-agent-confirm={`Delete test account ${account.label}`}
                  disabled={busy}
                  onClick={async () => { await onDelete(account); setConfirming(''); }}
                >
                  Confirm delete
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => setConfirming('')}>Cancel</Button>
              </div>
            </div>
          ) : (
            <>
              <Button variant="outline" disabled={busy} onClick={() => setConfirming('rotate')}>
                {account.has_active_key ? 'Rotate agent key' : 'Create agent key'}
              </Button>
              {account.has_active_key && (
                <Button variant="outline" disabled={busy} onClick={() => setConfirming('revoke')}>
                  Revoke key
                </Button>
              )}
              <Button variant="outline" disabled={busy} onClick={() => setConfirming('delete')}>
                Delete test account
              </Button>
            </>
          )}
        </div>
      </div>
    </article>
  );
}

export default function TestAccounts({ onAccessLost }) {
  const askId = useSearchParams()[0].get('ask');
  const [accounts, setAccounts] = useState(null);
  const [fridgeItems, setFridgeItems] = useState(null);
  const [fridgeError, setFridgeError] = useState('');
  const [grants, setGrants] = useState([]);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revealedKey, setRevealedKey] = useState(null);
  const [copiedKey, setCopiedKey] = useState('');
  const [refresh, setRefresh] = useState(0);

  const load = useCallback(async (signal) => {
    setError('');
    try {
      const [testerRes, libRes, grantsRes] = await Promise.all([
        adminRequest('/test-accounts', { signal }),
        commonsRequest('/fridge/library').catch((err) => ({ error: err.message })),
        commonsRequest('/fridge/grants').catch(() => ({ grants: [] })),
      ]);
      if (signal?.aborted) return;
      setAccounts(testerRes.test_accounts || []);
      setFridgeError(libRes.error || '');
      if (!libRes.error) setFridgeItems(libRes.items || []);
      setGrants(grantsRes.grants || []);
    } catch (err) {
      if (signal?.aborted || err.name === 'AbortError') return;
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    }
  }, [onAccessLost]);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load, refresh]);

  const rows = useMemo(() => shareRows(fridgeItems || []), [fridgeItems]);
  const grantsByUser = useMemo(() => {
    const map = new Map();
    for (const grant of grants) {
      let inner = map.get(grant.grantee_user_id);
      if (!inner) {
        inner = new Map();
        map.set(grant.grantee_user_id, inner);
      }
      inner.set(grant.library_id, grant);
    }
    return map;
  }, [grants]);

  const create = async (event) => {
    event.preventDefault();
    const cleaned = label.trim();
    if (!cleaned) return;
    setBusy(true); setError(''); setNotice(''); setCopiedKey('');
    try {
      const created = await adminRequest('/test-accounts', {
        method: 'POST',
        body: { label: cleaned },
      });
      setLabel('');
      setRevealedKey({ label: created.test_account.label, key: created.agent_key });
      setNotice(`Created test account ${created.test_account.label}.`);
      setRefresh((n) => n + 1);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleShareChange = async (account, shared, libraryIds, itemTitle) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const answer = await commonsRequest('/fridge/grants', {
        method: 'PUT',
        body: {
          grantee_user_id: account.test_user_id,
          shared,
          ...(libraryIds ? { library_ids: libraryIds } : {}),
        },
      });
      setGrants(answer.grants || []);
      setNotice(shared
        ? `${account.label} now has read-only access to ${itemTitle}.`
        : `Removed ${account.label}’s access to ${itemTitle}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSignInLink = async (accountId, target) => {
    setBusy(true); setError(''); setNotice('');
    try {
      return await adminRequest(`/test-accounts/${encodeURIComponent(accountId)}/sign-in-link`, {
        method: 'POST',
        body: { target },
      });
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleRotateKey = async (account) => {
    setBusy(true); setError(''); setNotice(''); setCopiedKey('');
    try {
      const rotated = await adminRequest(`/test-accounts/${encodeURIComponent(account.id)}/rotate-key`, {
        method: 'POST',
      });
      setRevealedKey({ label: account.label, key: rotated.agent_key });
      setNotice(`Rotated agent key for ${account.label}.`);
      setRefresh((n) => n + 1);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeKey = async (account) => {
    setBusy(true); setError(''); setNotice('');
    try {
      await adminRequest(`/test-accounts/${encodeURIComponent(account.id)}/key`, { method: 'DELETE' });
      setRevealedKey(null);
      setNotice(`Revoked agent key for ${account.label}.`);
      setRefresh((n) => n + 1);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (account) => {
    setBusy(true); setError(''); setNotice('');
    try {
      await adminRequest(`/test-accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      setRevealedKey(null);
      setNotice(`Deleted ${account.label} and revoked all of its shares.`);
      setRefresh((n) => n + 1);
    } catch (err) {
      if (err.status === 401 || err.status === 403) onAccessLost(err.status);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const copyAgentKey = async () => {
    if (!revealedKey?.key) return;
    try {
      await navigator.clipboard.writeText(revealedKey.key);
      setCopiedKey('Copied');
    } catch {
      setCopiedKey('Select the key and copy it.');
    }
  };

  return (
    <section className="admin-panel admin-card admin-testers" aria-busy={busy}>
      <header>
        <h2>Test accounts</h2>
        <Button variant="outline" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>
          Refresh
        </Button>
      </header>
      {askId && (
        <TesterAsk
          key={askId}
          id={askId}
          rows={rows}
          fridgeReady={fridgeItems !== null}
          fridgeError={fridgeError}
          onRetry={() => setRefresh((n) => n + 1)}
          onDone={() => setRefresh((n) => n + 1)}
          onAccessLost={onAccessLost}
        />
      )}
      <p className="admin-muted">
        Create isolated test accounts for agents so they can test Sprout and Commons without you signing in with Google.
        Test accounts can never become admins, touch your linked third-party accounts, or change your Fridge files.
      </p>
      <p className="admin-muted">
        To share read-only libraries with other real people too, open <Link to="/fridge?view=sharing">Fridge Sharing</Link>.
      </p>

      <form className="admin-controls" onSubmit={create}>
        <label>
          New test account name
          <Input
            type="text"
            maxLength={80}
            placeholder="Sprout QA"
            value={label}
            disabled={busy}
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={busy || !label.trim()}>
          {busy ? 'Working…' : 'Create test account'}
        </Button>
      </form>

      {error && <RequestError error={error} onRetry={!accounts ? () => setRefresh((n) => n + 1) : undefined} />}
      {notice && <p role="status" className="admin-muted">{notice}</p>}

      {revealedKey && (
        <section className="admin-role-confirm admin-tester-secret" role="region" aria-label="New agent key">
          <h3>Save the agent key for {revealedKey.label}</h3>
          <p className="admin-muted">
            Shown once. Save it in a private local file on your Mac (for example <code>~/.config/cozy-commons/tester.key</code> with <code>chmod 600</code>) and never paste it into Git or chat.
            Agents can then run <code>python3 scripts/cozy-tester.py --target sprout</code> to mint fresh 5-minute sign-in links on demand.
          </p>
          <div className="admin-controls">
            <Input
              readOnly
              data-agent-secret="Test account agent key"
              aria-label="Agent key"
              value={revealedKey.key}
              onFocus={(event) => event.target.select()}
            />
            <Button variant="outline" onClick={copyAgentKey}>
              {copiedKey === 'Copied' ? 'Copied' : 'Copy key'}
            </Button>
            <Button variant="outline" onClick={() => setRevealedKey(null)}>
              Done
            </Button>
          </div>
          {copiedKey && copiedKey !== 'Copied' && <p role="status" className="admin-muted">{copiedKey}</p>}
        </section>
      )}

      {accounts === null ? (
        !error && <Loading label="Loading test accounts" />
      ) : accounts.length === 0 ? (
        <p className="admin-muted">No test accounts yet. Create one above, then turn on read-only access for Sprout or any Fridge library.</p>
      ) : (
        <div className="admin-testers-list">
          {accounts.map((account) => (
            <TesterCard
              key={account.id}
              account={account}
              rows={rows}
              grantsMap={grantsByUser.get(account.test_user_id) || new Map()}
              fridgeReady={fridgeItems !== null}
              fridgeError={fridgeError}
              busy={busy}
              onShareChange={handleShareChange}
              onSignInLink={handleSignInLink}
              onRotateKey={handleRotateKey}
              onRevokeKey={handleRevokeKey}
              onDelete={handleDelete}
            />
          ))}
        </div>
      )}
    </section>
  );
}
