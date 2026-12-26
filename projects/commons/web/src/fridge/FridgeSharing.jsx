import React, { useEffect, useId, useMemo, useState } from 'react';
import { Check, Plus } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes, problem } from './fridgeContent.js';
import { SECTIONS, peopleOf, rowState, shareRows } from './sharing.js';
import { useGrants } from './useGrants.js';

const nameOf = (person) => person.name || person.typed || `Account ${person.id.slice(0, 8)}`;

function lookupProblem(err) {
  if (err?.code === 'not_found') return 'No account matches that. They need to sign in to Cozy Commons once first.';
  if (err?.code === 'invalid_request') return 'That is your own account. Enter a different one.';
  return problem(err);
}

function ShareRow({ row, person, busy, onChange }) {
  const { state, ends } = rowState(row, person.grants);
  const titleId = useId();
  const details = [
    formatBytes(row.bytes),
    row.older > 0 && `${row.older} older ${row.older === 1 ? 'copy' : 'copies'} not included`,
    ends && `Until ${new Date(ends).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`,
  ].filter(Boolean).join(' · ');
  return (
    <li className="fridge-share-row">
      <div className="fridge-share-row__text">
        <strong id={titleId}>{row.title}</strong>
        <span>{details}</span>
        {row.note && <span className={row.ownCopy ? undefined : 'fridge-share-row__warn'}>{row.note}</span>}
        {state === 'some' && !row.ownCopy && (
          <span className="fridge-share-row__warn">
            {nameOf(person)} is missing the newest files. Turn this on to add them.
          </span>
        )}
      </div>
      {row.ownCopy && state === 'off' ? <span className="fridge-share-row__fixed">Can’t be shared</span> : (
        <Switch
          checked={state === 'on'}
          disabled={busy || (row.ownCopy && state !== 'on')}
          aria-labelledby={titleId}
          onCheckedChange={(on) => onChange(on, on ? row.newest : row.all)}
        />
      )}
    </li>
  );
}

function KidsStatus({ rows, person }) {
  const missing = rows.filter((row) => rowState(row, person.grants).state !== 'on').map((row) => row.title);
  return (
    <>
      <p className="fridge-share-kids" data-full={missing.length === 0 || undefined} role="status">
        {missing.length === 0
          ? <><Check size={16} aria-hidden="true" />{nameOf(person)} has full access to the kids arcade.</>
          : `Still needed for full access: ${missing.join(', ')}.`}
      </p>
      <ul className="fridge-share-list">
        <li className="fridge-share-row">
          <div className="fridge-share-row__text">
            <strong>Cozy Kids games</strong>
            <span>Open to every signed-in account. Nothing to share.</span>
          </div>
          <span className="fridge-share-row__fixed">Always on</span>
        </li>
      </ul>
    </>
  );
}

export default function FridgeSharing({ items }) {
  const { grants, saving, load: loadGrants, change: changeGrants } = useGrants();
  const [testAccounts, setTestAccounts] = useState([]);
  const [added, setAdded] = useState([]);
  const [picked, setPicked] = useState(null);
  const [adding, setAdding] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false;
    setError('');
    Promise.all([
      commonsRequest('/fridge/grants'),
      commonsRequest('/account/test-accounts/summary').catch(() => ({ test_accounts: [] })),
    ]).then(
      ([answer, testers]) => {
        if (!gone) {
          loadGrants(answer.grants || []);
          setTestAccounts(Array.isArray(testers?.test_accounts) ? testers.test_accounts : []);
        }
      },
      (err) => { if (!gone) setError(problem(err)); },
    );
    return () => { gone = true; };
  }, [attempt, loadGrants]);

  const rows = useMemo(() => shareRows(items), [items]);
  const testIds = useMemo(() => new Set(testAccounts.map((entry) => entry.user_id)), [testAccounts]);
  const people = useMemo(() => {
    const listed = peopleOf(grants || []).map((entry) => ({ ...entry, isTestAccount: testIds.has(entry.id) }));
    const known = new Set(listed.map(({ id }) => id));
    const testers = testAccounts
      .filter((entry) => !known.has(entry.user_id))
      .map((entry) => ({ id: entry.user_id, name: entry.label, grants: new Map(), isTestAccount: true }));
    for (const entry of testers) known.add(entry.id);
    return [...listed, ...testers, ...added.filter(({ id }) => !known.has(id))]
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  }, [grants, testAccounts, testIds, added]);
  const person = people.find(({ id }) => id === picked) || people[0] || null;

  const run = async (work, explain = problem) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  };

  const change = async (shared, libraryIds, said) => {
    setAdded((list) => (list.some(({ id }) => id === person.id) ? list : [...list, { ...person, grants: new Map() }]));
    setPicked(person.id);
    setError('');
    setNotice('');
    try {
      await changeGrants(person, shared, libraryIds);
      setNotice(said);
    } catch (err) {
      setError(problem(err));
    }
  };

  const add = (event) => {
    event.preventDefault();
    const grantee = typed.trim();
    if (!grantee) return;
    run(async () => {
      const found = await commonsRequest('/fridge/grants/person', { method: 'POST', body: { grantee } });
      setAdded((list) => [
        ...list.filter(({ id }) => id !== found.grantee_user_id),
        { id: found.grantee_user_id, name: found.grantee_name || null, typed: grantee, grants: new Map() },
      ]);
      setPicked(found.grantee_user_id);
      setTyped('');
      setAdding(false);
    }, lookupProblem);
  };

  if (!grants) {
    return error
      ? <p role="alert" className="cc-notice cc-notice--error">{error}{' '}
        <button type="button" className="cc-button cc-button--ghost" onClick={() => setAttempt((n) => n + 1)}>Try again</button></p>
      : <p role="status" className="cc-account-muted">Loading who you share with…</p>;
  }

  const showForm = adding || people.length === 0;
  return (
    <div className="fridge-sharing">
      <h3>Sharing</h3>
      <p className="cc-account-muted">Pick a person, then turn on what they can open. They can play and watch, but never change your files.</p>

      <div className="fridge-share-people" role="group" aria-label="People">
        {people.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className="fridge-chip"
            aria-pressed={entry.id === person?.id}
            disabled={busy}
            onClick={() => { setPicked(entry.id); setNotice(''); setError(''); }}
          >
            {nameOf(entry)}{entry.isTestAccount ? ' (Test)' : ''}
          </button>
        ))}
        {people.length > 0 && (
          <button type="button" className="fridge-chip" aria-expanded={showForm} onClick={() => setAdding(!adding)}>
            <Plus size={14} aria-hidden="true" /> Add person
          </button>
        )}
      </div>

      {showForm && (
        <form className="cc-fridge-share-form fridge-share-add" onSubmit={add}>
          <label>
            <span>Their email or username</span>
            <input
              type="text"
              inputMode="email"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck="false"
              maxLength={320}
              required
              value={typed}
              disabled={busy}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          <button type="submit" className="cc-button cc-button--primary cc-fridge-share-form__submit" disabled={busy || !typed.trim()}>
            Add
          </button>
        </form>
      )}

      {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
      <p role="status" className="fridge-share-notice">{notice}</p>

      {person && (
        <section aria-label={`What ${nameOf(person)} can open`}>
          <div className="fridge-share-person">
            <div>
              <h4>{nameOf(person)}</h4>
              {person.typed && person.typed !== person.name && <span className="cc-account-muted">{person.typed}</span>}
            </div>
            {person.grants.size > 0 && (
              <button
                type="button"
                className="cc-button cc-button--ghost"
                disabled={busy}
                onClick={() => change(false, null, `${nameOf(person)} can no longer open any of your files.`)}
              >
                Remove all
              </button>
            )}
          </div>
          {SECTIONS.map(([key, title]) => {
            const inSection = rows.filter((row) => row.section === key);
            if (inSection.length === 0 && key !== 'kids') return null;
            return (
              <section key={key} aria-label={title} className="fridge-share-section">
                <h5>{title}</h5>
                {key === 'kids' && <KidsStatus rows={inSection} person={person} />}
                {inSection.length > 0 && (
                  <ul className="fridge-share-list">
                    {inSection.map((row) => (
                      <ShareRow
                        key={row.id}
                        row={row}
                        person={person}
                        busy={busy}
                        onChange={(on, ids) => change(on, ids, on
                          ? `${nameOf(person)} can open ${row.title}.`
                          : `${nameOf(person)} can no longer open ${row.title}.`)}
                      />
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </section>
      )}
    </div>
  );
}
