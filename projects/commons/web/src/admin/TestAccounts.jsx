import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { Switch } from '@/components/ui/switch';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes } from '../fridge/fridgeContent.js';
import { SECTIONS, peopleOf, rowState, shareRows, withChanges } from '../fridge/sharing.js';
import { useSaves } from '../fridge/useSaves.js';
import { adminRequest } from './api.js';
import { Confirmation, Loading, RequestError, useConfirmation } from './AdminControls.jsx';

const TARGETS = { sprout: 'Sprout', commons: 'Cozy Commons', workout: 'Workout', chefs: 'Cozy Chefs' };
const ASK_AN_AGENT = 'Connect this computer to my Cozy Commons test account. In the cozy-commons repo, run '
  + '`python3 scripts/cozy-tester.py connect`, send me the link and code it prints, and keep it running until I tap Allow.';
const NO_GRANTS = new Map();

const used = (value) => (value ? `Used ${new Date(value).toLocaleString([], {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
})}` : 'Not used yet');

function CopyButton({ text, children }) {
  const [said, setSaid] = useState('');
  useEffect(() => {
    if (!said) return undefined;
    const timer = setTimeout(() => setSaid(''), 2500);
    return () => clearTimeout(timer);
  }, [said]);
  const copy = () => navigator.clipboard.writeText(text).then(() => setSaid('Copied'), () => setSaid('Select and copy it'));
  return <Button variant="outline" onClick={copy}><span aria-live="polite">{said || children}</span></Button>;
}

function SwitchRow({ title, details, children, ...props }) {
  const id = useId();
  return <li className="admin-tester-row">
    <div>
      <strong id={id}>{title}</strong>
      <span className="admin-user-email">{details}</span>
    </div>
    {children || <Switch aria-labelledby={id} {...props} />}
  </li>;
}

function FridgeChoices({ rows, grants, onShare }) {
  if (!rows) return null;
  if (rows.length === 0) return <p className="admin-muted">You have not published anything to your Fridge yet.</p>;
  return SECTIONS.map(([key, title]) => {
    const inSection = rows.filter((row) => row.section === key && !row.ownCopy);
    return inSection.length > 0 && <section key={key} aria-label={title}>
      <h4>{title}</h4>
      <ul>{inSection.map((row) => <SwitchRow key={row.id} title={row.title} details={formatBytes(row.bytes)}
        checked={rowState(row, grants).state === 'on'}
        onCheckedChange={(on) => onShare(on, on ? row.newest : row.all)} />)}</ul>
    </section>;
  });
}

function Secret({ label, value, hint, onClose }) {
  return <div className="admin-tester-secret">
    <p>{hint}</p>
    <Input readOnly data-agent-secret={label} aria-label={label} value={value} onFocus={(event) => event.target.select()} />
    <div className="admin-row-actions">
      <CopyButton text={value}>Copy</CopyButton>
      <Button variant="outline" onClick={onClose}>Done</Button>
    </div>
  </div>;
}

function TesterCard({ account, rows, grants, onEverything, onShare, run }) {
  const [target, setTarget] = useState('sprout');
  const [secret, setSecret] = useState(null);
  const [busy, setBusy] = useState(false);
  const removal = useConfirmation();
  const path = `/test-accounts/${encodeURIComponent(account.id)}`;

  const act = async (work, options) => {
    setBusy(true);
    await run(work, options);
    setBusy(false);
  };
  const signInLink = () => act(async () => {
    const link = await adminRequest(`${path}/sign-in-link`, { method: 'POST', body: { target } });
    setSecret({
      label: 'Sign-in link', value: link.sign_in_url,
      hint: `Works once, for ${Math.round(link.expires_in_seconds / 60)} minutes. Whoever opens it is signed in to ${TARGETS[target]} as ${account.label}.`,
    });
  });
  const makeKey = () => act(async () => {
    const made = await adminRequest(`${path}/keys`, { method: 'POST', body: { name: 'Key made by hand' } });
    setSecret({ label: 'Key', value: made.agent_key, hint: 'Shown once. Save it on the agent’s computer as ~/.config/cozy-commons/tester.key.' });
  }, { reload: true });

  return <article className="admin-panel admin-tester" aria-label={account.label} aria-busy={busy}>
    <header>
      <h3>{account.label}</h3>
      <span className="admin-muted">{used(account.last_used_at)}</span>
    </header>

    <ul><SwitchRow title="Everything in my Fridge" details="Includes anything you add later. Read-only."
      checked={account.opens_everything} onCheckedChange={onEverything} /></ul>
    {!account.opens_everything && <FridgeChoices rows={rows} grants={grants} onShare={onShare} />}

    <section aria-label="Connected computers">
      <h4>Connected computers</h4>
      {account.computers.length === 0 ? <p className="admin-muted">None yet.</p> : <ul>
        {account.computers.map((computer) => <SwitchRow key={computer.id} title={computer.name} details={used(computer.last_used_at)}>
          <Button variant="outline" disabled={busy} aria-label={`Disconnect ${computer.name}`}
            data-agent-confirm={`Disconnect ${computer.name} from ${account.label}`}
            onClick={() => act(() => adminRequest(`${path}/keys/${encodeURIComponent(computer.id)}`, { method: 'DELETE' }), { reload: true })}>
            Disconnect
          </Button>
        </SwitchRow>)}
      </ul>}
    </section>

    <details className="admin-disclosure">
      <summary ref={removal.fallback}>More</summary>
      <div className="admin-tester-more">
        <div className="admin-controls">
          <label>One-time sign-in link for
            <select className="admin-select" value={target} disabled={busy} onChange={(event) => setTarget(event.target.value)}>
              {Object.entries(TARGETS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <Button variant="outline" disabled={busy} onClick={signInLink}>Get link</Button>
        </div>
        <div className="admin-row-actions">
          <Button variant="outline" disabled={busy} onClick={makeKey}>Make a key by hand</Button>
          <Button variant="outline" disabled={busy} onClick={(event) => removal.open(event, account)}>Delete account</Button>
        </div>
        {secret && <Secret {...secret} onClose={() => setSecret(null)} />}
        {removal.pending && <Confirmation label="Delete" busy={busy} onCancel={removal.close}
          message={`Delete ${account.label}? Its computers and access stop working right away.`}
          onConfirm={() => act(() => adminRequest(path, { method: 'DELETE' }), { reload: true })} />}
      </div>
    </details>
  </article>;
}

export default function TestAccounts({ onAccessLost }) {
  const [accounts, setAccounts] = useState(null);
  const [items, setItems] = useState(null);
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [fridgeTry, setFridgeTry] = useState(0);
  const sending = useRef(Promise.resolve());
  const lastTap = useRef(new Map());
  const [shared, setShared] = useState([]);

  const failed = useCallback((err) => {
    if (err.status === 401 || err.status === 403) onAccessLost(err.status);
    else setError(err.message);
  }, [onAccessLost]);
  const [changes, save] = useSaves(setShared, failed);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    adminRequest('/test-accounts', { signal }).then((data) => {
      if (!signal.aborted) setAccounts(data.test_accounts);
    }).catch((err) => { if (!signal.aborted) failed(err); });
    return () => controller.abort();
  }, [failed, refresh]);

  useEffect(() => {
    let gone = false;
    Promise.all([commonsRequest('/fridge/library'), commonsRequest('/fridge/grants')]).then(([library, answer]) => {
      if (gone) return;
      setItems(library.items || []);
      setShared(answer.grants || []);
    }).catch((err) => { if (!gone) setError(err.message); });
    return () => { gone = true; };
  }, [fridgeTry]);

  const rows = useMemo(() => items && shareRows(items), [items]);
  const grantsOf = useMemo(() => new Map(peopleOf(withChanges(shared, changes)).map((person) => [person.id, person.grants])), [shared, changes]);

  const run = async (work, { reload = false } = {}) => {
    setError('');
    try {
      await work();
      if (reload) setRefresh((n) => n + 1);
      return true;
    } catch (err) {
      failed(err);
      return false;
    }
  };

  const setEverything = async (account, on) => {
    const show = (value) => setAccounts((list) => list.map((entry) => (
      entry.id === account.id ? { ...entry, opens_everything: value } : entry)));
    show(on);
    setError('');
    const tap = {};
    lastTap.current.set(account.id, tap);
    const kept = sending.current.then(() => adminRequest(`/test-accounts/${encodeURIComponent(account.id)}`, {
      method: 'PATCH', body: { opens_everything: on },
    })).then(() => true, (err) => { failed(err); return false; });
    sending.current = kept;
    if (await kept || tap !== lastTap.current.get(account.id)) return;
    show(!on);
    setRefresh((n) => n + 1);
  };

  const retry = () => {
    setError('');
    if (!accounts) setRefresh((n) => n + 1);
    if (!items) setFridgeTry((n) => n + 1);
  };

  const create = async (event) => {
    event.preventDefault();
    setCreating(true);
    if (await run(() => adminRequest('/test-accounts', { method: 'POST', body: { label: label.trim() } }), { reload: true })) setLabel('');
    setCreating(false);
  };

  return <section className="admin-testers">
    <header>
      <h2>Test accounts</h2>
      <p>Agents sign in as these to try your apps. They can look, listen and play. They can’t change your files or use your account.</p>
    </header>

    <section className="admin-panel admin-tester-ask" aria-labelledby="connect-an-agent">
      <h3 id="connect-an-agent">Connect an agent</h3>
      <p>Send it this message. It answers with a link. Open the link, tap <strong>Allow</strong>, and it is connected.</p>
      <blockquote>{ASK_AN_AGENT}</blockquote>
      <CopyButton text={ASK_AN_AGENT}>Copy message</CopyButton>
    </section>

    {error && <RequestError error={error} onRetry={accounts && items ? undefined : retry} />}
    <p className="admin-muted" role="status">{changes.length > 0 ? 'Saving…' : ''}</p>

    {accounts === null ? !error && <Loading label="Loading test accounts" /> : accounts.map((account) => <TesterCard
      key={account.id} account={account} rows={rows} grants={grantsOf.get(account.test_user_id) || NO_GRANTS} run={run}
      onEverything={(on) => setEverything(account, on)}
      onShare={(on, ids) => { setError(''); save(account.test_user_id, ids, on); }} />)}

    {accounts && <details className="admin-disclosure">
      <summary>{accounts.length ? 'Add another test account' : 'Make a test account without an agent'}</summary>
      {accounts.length === 0 && <p className="admin-muted">You can skip this. Allowing your first agent makes one for you.</p>}
      <form className="admin-controls" onSubmit={create}>
        <label>Name<Input maxLength={80} placeholder="Kids tester" value={label} disabled={creating} onChange={(event) => setLabel(event.target.value)} /></label>
        <Button type="submit" disabled={creating || !label.trim()}>{creating ? 'Adding…' : 'Add'}</Button>
      </form>
    </details>}
    <p className="admin-muted">Sharing with a real person? Use <Link to="/fridge?view=sharing">Fridge Sharing</Link>.</p>
  </section>;
}
