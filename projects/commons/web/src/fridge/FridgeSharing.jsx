import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Plus } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { commonsRequest } from '../components/commonsIdentity.js';
import { formatBytes, problem } from './fridgeContent.js';
import { SECTIONS, peopleOf, rowState, shareRows, withChanges } from './sharing.js';

const SEARCH_DELAY_MS = 250;
const IDS_PER_SAVE = 100;
const usernamePart = (typed) => {
  const part = typed.trim().replace(/^@/, '').toLowerCase();
  return /^[a-z0-9_-]{2,30}$/.test(part) ? part : '';
};
const nameOf = (person) => person.name || (person.username && `@${person.username}`) || `Account ${person.id.slice(0, 8)}`;

function lookupProblem(err) {
  if (err?.code === 'not_found') return 'No account matches that. They need to sign in to Cozy Commons once first.';
  if (err?.code === 'invalid_request') return 'That is your own account. Enter a different one.';
  return problem(err);
}

function useMatches(typed) {
  const part = usernamePart(typed);
  const [found, setFound] = useState({ part: '', people: [], failed: '' });
  useEffect(() => {
    if (!part) return undefined;
    let gone = false;
    const timer = setTimeout(() => {
      commonsRequest('/fridge/grants/search', { method: 'POST', body: { username: part } }).then(
        (answer) => { if (!gone) setFound({ part, people: answer.people || [], failed: '' }); },
        (err) => { if (!gone) setFound({ part, people: [], failed: problem(err) }); },
      );
    }, SEARCH_DELAY_MS);
    return () => { gone = true; clearTimeout(timer); };
  }, [part]);
  return part ? { ...found, waiting: found.part !== part } : { people: [], failed: '', waiting: false, idle: true };
}

// Switches flip at once. Changes made while one save is running go out together in the next.
function useSaves(onSaved, onFailed) {
  const waiting = useRef(new Map());
  const running = useRef(false);
  const [changes, setChanges] = useState([]);
  const show = () => setChanges([...waiting.current.values()]);

  const send = async () => {
    if (running.current) return;
    running.current = true;
    while (waiting.current.size > 0) {
      const all = [...waiting.current.entries()];
      const { person, on } = all[0][1];
      const batch = all.filter(([, change]) => change.person === person && change.on === on).slice(0, IDS_PER_SAVE);
      const settle = () => batch.forEach(([key, change]) => {
        if (waiting.current.get(key) === change) waiting.current.delete(key);
      });
      try {
        const answer = await commonsRequest('/fridge/grants', {
          method: 'PUT',
          body: { grantee_user_id: person, shared: on, library_ids: batch.map(([, change]) => change.library) },
        });
        settle();
        onSaved(answer.grants || []);
      } catch (err) {
        settle();
        onFailed(err);
      }
      show();
    }
    running.current = false;
  };

  const save = (person, libraries, on) => {
    for (const library of libraries) {
      const key = `${person}/${library}`;
      waiting.current.delete(key);
      waiting.current.set(key, { person, library, on });
    }
    show();
    send();
  };
  return [changes, save];
}

function ShareRow({ row, person, onChange }) {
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
          disabled={row.ownCopy && state !== 'on'}
          aria-labelledby={titleId}
          onCheckedChange={(on) => onChange(on, on ? row.newest : row.all)}
        />
      )}
    </li>
  );
}

const listed = (titles) => (titles.length > 4 ? `${titles.slice(0, 3).join(', ')} and ${titles.length - 3} more` : titles.join(', '));

function ShareGroup({ id, title, rows, person, onChange }) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const listId = useId();
  const kids = id === 'kids';
  const offered = rows.filter((row) => !row.ownCopy);
  const states = offered.map((row) => rowState(row, person.grants).state);
  const on = states.filter((state) => state === 'on').length;
  const full = on === offered.length;
  const notes = [...new Set(offered.map((row) => row.note).filter(Boolean))];
  const flip = (next) => onChange(next, next
    ? offered.flatMap((row) => row.newest).filter((library) => !person.grants.has(library))
    : rows.flatMap((row) => row.all).filter((library) => person.grants.has(library)));

  return (
    <section aria-label={title} className="fridge-share-section">
      <div className="fridge-share-row fridge-share-group">
        <div className="fridge-share-row__text">
          <h5 id={titleId}>{title}</h5>
          {offered.length > 0 && <span>{listed(offered.map((row) => row.title))}</span>}
          {kids && full && (
            <span className="fridge-share-kids"><Check size={16} aria-hidden="true" />{nameOf(person)} has full access to the kids arcade.</span>
          )}
          {kids && !full && <span>Every other kids game is already on for everyone.</span>}
          {!kids && offered.length > 1 && <span>{full ? 'All on' : `${on} of ${offered.length} on`}</span>}
          {states.includes('some') && (
            <span className="fridge-share-row__warn">{nameOf(person)} is missing the newest files. Turn this on to add them.</span>
          )}
          {notes.map((note) => <span key={note} className="fridge-share-row__warn">{note}</span>)}
        </div>
        {offered.length > 0
          ? <Switch checked={full} aria-labelledby={titleId} onCheckedChange={flip} />
          : <span className="fridge-share-row__fixed">{kids ? 'Always on' : 'Can’t be shared'}</span>}
      </div>
      {rows.length > 1 && (
        <button type="button" className="fridge-share-more" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
          {open ? 'Hide the list' : 'Pick one by one'} <ChevronDown size={16} aria-hidden="true" />
        </button>
      )}
      {open && (
        <ul id={listId} className="fridge-share-list">
          {rows.map((row) => <ShareRow key={row.id} row={row} person={person} onChange={onChange} />)}
        </ul>
      )}
    </section>
  );
}

function searchHint({ idle, waiting, failed, people }) {
  if (idle) return 'Type at least 2 letters of a username, or a full email.';
  if (waiting) return 'Looking…';
  if (failed) return failed;
  if (people.length > 0) return 'Tap the right person.';
  return 'No matches. Check the spelling, or type their full email and tap Add.';
}

export default function FridgeSharing({ items }) {
  const [saved, setSaved] = useState(null);
  const [testAccounts, setTestAccounts] = useState([]);
  const [added, setAdded] = useState([]);
  const [picked, setPicked] = useState(null);
  const [adding, setAdding] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);
  const hintId = useId();
  const [attempt, setAttempt] = useState(0);
  const matches = useMatches(typed);
  const [changes, save] = useSaves(setSaved, (err) => setError(`That did not save, so it was switched back. ${problem(err)}`));
  const grants = useMemo(() => saved && withChanges(saved, changes), [saved, changes]);

  useEffect(() => {
    let gone = false;
    setError('');
    Promise.all([
      commonsRequest('/fridge/grants'),
      commonsRequest('/account/test-accounts/summary').catch(() => ({ test_accounts: [] })),
    ]).then(
      ([answer, testers]) => {
        if (!gone) {
          setSaved(answer.grants || []);
          setTestAccounts(Array.isArray(testers?.test_accounts) ? testers.test_accounts : []);
        }
      },
      (err) => { if (!gone) setError(problem(err)); },
    );
    return () => { gone = true; };
  }, [attempt]);

  const rows = useMemo(() => shareRows(items), [items]);
  const testIds = useMemo(() => new Set(testAccounts.map((entry) => entry.user_id)), [testAccounts]);
  const people = useMemo(() => {
    const met = new Map([...testAccounts.map((entry) => [entry.user_id, { name: entry.label }]), ...added.map((entry) => [entry.id, entry])]);
    const listed = peopleOf(grants || []).map((entry) => ({
      ...entry, name: entry.name || met.get(entry.id)?.name || null, username: met.get(entry.id)?.username, isTestAccount: testIds.has(entry.id),
    }));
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
    try {
      await work();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  };

  const change = (on, libraries) => {
    setError('');
    setTouched(true);
    setAdded((list) => (list.some(({ id }) => id === person.id) ? list : [...list, { ...person, grants: new Map() }]));
    setPicked(person.id);
    save(person.id, libraries, on);
  };

  const choose = (entry) => {
    setAdded((list) => [...list.filter(({ id }) => id !== entry.id), { ...entry, grants: new Map() }]);
    setPicked(entry.id);
    setTyped('');
    setAdding(false);
    setError('');
    setTouched(false);
  };

  const add = (event) => {
    event.preventDefault();
    const grantee = typed.trim();
    if (!grantee) return;
    run(async () => {
      const found = await commonsRequest('/fridge/grants/person', { method: 'POST', body: { grantee } });
      choose({ id: found.grantee_user_id, name: found.grantee_name || null, username: usernamePart(grantee) || null });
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
      <p className="cc-account-muted">Pick a person, then turn on what they can open. It saves by itself. They can never change your files.</p>

      <div className="fridge-share-people" role="group" aria-label="People">
        {people.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className="fridge-chip"
            aria-pressed={entry.id === person?.id}
            disabled={busy}
            onClick={() => { setPicked(entry.id); setTouched(false); setError(''); }}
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
            <span>Their username or email</span>
            <input
              type="text"
              placeholder="Start typing a username"
              aria-describedby={hintId}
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
      {showForm && (
        <div className="fridge-share-matches">
          {matches.people.length > 0 && (
            <ul aria-label="Matching usernames" aria-busy={matches.waiting}>
              {matches.people.map((match) => (
                <li key={match.user_id}>
                  <button type="button" disabled={busy} onClick={() => choose({ id: match.user_id, name: match.name, username: match.username })}>
                    <strong>@{match.username}</strong>
                    {match.name && <span>{match.name}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p id={hintId} role="status" className="cc-account-muted">{searchHint(matches)}</p>
        </div>
      )}

      {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}

      {person && (
        <section aria-label={`What ${nameOf(person)} can open`}>
          <div className="fridge-share-person">
            <div>
              <h4>{nameOf(person)}</h4>
              {person.name && person.username && <span className="cc-account-muted">@{person.username}</span>}
            </div>
            {person.grants.size > 0 && (
              <button
                type="button"
                className="cc-button cc-button--ghost"
                onClick={() => change(false, [...person.grants.keys()])}
              >
                Remove all
              </button>
            )}
          </div>
          <p role="status" className="fridge-share-notice">{changes.length > 0 ? 'Saving…' : touched && !error ? 'Saved' : ''}</p>
          {SECTIONS.map(([key, title]) => {
            const inSection = rows.filter((row) => row.section === key);
            if (inSection.length === 0 && key !== 'kids') return null;
            return <ShareGroup key={`${person.id}/${key}`} id={key} title={title} rows={inSection} person={person} onChange={change} />;
          })}
        </section>
      )}
    </div>
  );
}
