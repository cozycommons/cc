import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import SiteHeader from '../components/SiteHeader.jsx';
import { commonsRequest, signInToCommons, useCommonsIdentity } from '../components/commonsIdentity.js';
import FridgeCache from './FridgeCache.jsx';
import FridgeMetrics from './FridgeMetrics.jsx';
import { NO_CONTENT_ORIGIN, formatBytes, libraryTitle, mediaKind, memberUrl, openEntry, problem } from './fridgeContent.js';
import '@cozy/design-system/cozy-wabi/components.css';
import '../account/account.css';
import './fridge.css';

const KINDS = { media: 'Media', site: 'Site', game: 'Game' };
const STATES = { cold: 'Cold', queued: 'Queued', filling: 'Thawing', hot: 'Hot' };
const READY = new Set(['filling', 'hot']);
const RETRY_MS = 5000;
const MAX_RETRIES = 24;

function memberState(member) {
  const label = STATES[member.state] || member.state;
  if (member.state === 'filling' && member.size > 0 && member.bytes_ready > 0) {
    const pct = Math.min(99, Math.floor((member.bytes_ready / member.size) * 100));
    return `${label} (${pct}%)`;
  }
  return label;
}

export function useTickets() {
  const tickets = useRef(new Map());
  return useCallback(async (libraryId) => {
    const held = tickets.current.get(libraryId);
    if (held && Date.parse(held.expires_at) - Date.now() > 60_000) return held.base_url;
    const issued = await commonsRequest(`/fridge/library/${encodeURIComponent(libraryId)}/ticket`, { method: 'POST', body: {} });
    tickets.current.set(libraryId, issued);
    return issued.base_url;
  }, []);
}

function Player({ item, member, ticket, refresh, videos, onPick }) {
  const [phase, setPhase] = useState('opening');
  const [src, setSrc] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const retries = useRef(0);
  const kind = mediaKind(member.content_type);
  const ready = READY.has(member.state);

  useEffect(() => { retries.current = 0; setAttempt(0); setPhase('opening'); setError(''); setSrc(''); }, [item.library_id, member.path]);

  useEffect(() => {
    if (phase !== 'opening') return undefined;
    let cancelled = false;
    (async () => {
      try {
        const base = await ticket(item.library_id);
        const url = memberUrl(base, member.path);
        if (cancelled) return;
        if (!url) { setPhase('failed'); setError('This file has a path the browser cannot open safely.'); return; }
        setSrc(url);
        if (!ready && member.state === 'cold') {
          await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/warm`, { method: 'POST', body: { paths: [member.path] } });
          if (!cancelled) refresh();
        }
        if (!cancelled) setPhase(ready ? 'playing' : 'thawing');
      } catch (err) {
        if (!cancelled) { setPhase('failed'); setError(problem(err)); }
      }
    })();
    return () => { cancelled = true; };
  }, [phase, item.library_id, member.path, member.state, ready, ticket, refresh]);

  useEffect(() => {
    if (phase !== 'thawing') return undefined;
    const timer = setTimeout(() => {
      retries.current += 1;
      if (retries.current > MAX_RETRIES) { setPhase('failed'); setError('This file is taking too long to thaw. Check that a machine holding your Drive is online.'); return; }
      refresh();
      setAttempt((value) => value + 1);
    }, RETRY_MS);
    return () => clearTimeout(timer);
  }, [phase, attempt, refresh]);

  useEffect(() => { if (phase === 'thawing' && ready && attempt > 0) setPhase('playing'); }, [phase, ready, attempt]);

  const failed = () => setPhase('thawing');
  const position = videos.findIndex((video) => video.path === member.path);
  const mediaKey = `${member.path}#${attempt}`;
  const mediaProps = { src, onError: failed };

  return <section className="cc-fridge-player" aria-label="Player">
    <h3 className="cc-fridge-subheading cc-fridge-path">{member.path}</h3>
    {phase === 'opening' && <p role="status" className="cc-account-muted">Opening…</p>}
    {phase === 'thawing' && <p role="status" className="cc-account-muted">Thawing from your freezer: {memberState(member)}. Retrying every few seconds.</p>}
    {phase === 'failed' && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
    {phase === 'playing' && src && (
      kind === 'video' ? <video key={mediaKey} {...mediaProps} controls preload="metadata" data-testid="fridge-video" />
        : kind === 'audio' ? <audio key={mediaKey} {...mediaProps} controls preload="metadata" data-testid="fridge-audio" />
          : kind === 'image' ? <img key={mediaKey} {...mediaProps} alt={member.path} data-testid="fridge-image" />
            : kind === 'pdf' ? <iframe key={mediaKey} src={src} title={member.path} className="cc-fridge-pdf" data-testid="fridge-pdf" />
              : <p><a href={src} target="_blank" rel="noopener noreferrer">Download {member.path}</a></p>
    )}
    {kind === 'video' && videos.length > 1 && position >= 0 && <div className="cc-fridge-course" role="group" aria-label="Course">
      <button type="button" className="cc-button cc-button--secondary" disabled={position === 0} onClick={() => onPick(videos[position - 1])}>Previous</button>
      <span className="cc-account-muted">{position + 1} of {videos.length}</span>
      <button type="button" className="cc-button cc-button--secondary" disabled={position === videos.length - 1} onClick={() => onPick(videos[position + 1])}>Next</button>
    </div>}
  </section>;
}

function Members({ item, ticket, onOpenEntry }) {
  const [pages, setPages] = useState([]);
  const [next, setNext] = useState(null);
  const [error, setError] = useState('');
  const [current, setCurrent] = useState(null);
  const pagesRef = useRef(pages);
  pagesRef.current = pages;

  const fetchPage = useCallback((cursor) => commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/members${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`), [item.library_id]);

  const loadMore = useCallback(async (cursor) => {
    setError('');
    try {
      const page = await fetchPage(cursor);
      setPages((existing) => [...(cursor ? existing : []), { cursor, members: page.members || [] }]);
      setNext(page.next || null);
    } catch (err) { setError(problem(err)); }
  }, [fetchPage]);

  useEffect(() => { loadMore(''); }, [loadMore]);

  const members = useMemo(() => pages.flatMap((page) => page.members), [pages]);
  const videos = useMemo(() => members.filter((member) => mediaKind(member.content_type) === 'video'), [members]);
  const shown = current && (members.find((member) => member.path === current) || null);

  const refresh = useCallback(async () => {
    const index = pagesRef.current.findIndex((page) => page.members.some((member) => member.path === current));
    if (index < 0) return;
    const page = await fetchPage(pagesRef.current[index].cursor).catch(() => null);
    if (page) setPages((existing) => existing.map((entry, at) => (at === index ? { ...entry, members: page.members || [] } : entry)));
  }, [current, fetchPage]);

  const openFirst = () => {
    const start = item.entry ? members.find((member) => member.path === item.entry) : videos[0] || members[0];
    if (start) setCurrent(start.path);
  };

  return <div className="cc-fridge-members">
    <div className="cc-account-confirm">
      {item.kind === 'media'
        ? <button type="button" className="cc-button cc-button--primary" disabled={members.length === 0} onClick={openFirst}>Open {libraryTitle(item.label)}</button>
        : <button type="button" className="cc-button cc-button--primary" onClick={() => onOpenEntry(item)}>Open {libraryTitle(item.label)} in a new tab</button>}
    </div>
    {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
    {shown && <Player item={item} member={shown} ticket={ticket} refresh={refresh} videos={videos} onPick={(member) => setCurrent(member.path)} />}
    <table className="cc-fridge-table">
      <caption className="cc-account-muted">{item.kind === 'media' && videos.length > 1 ? `Course · ${videos.length} videos` : `${item.member_count} files`}</caption>
      <thead><tr><th scope="col">File</th><th scope="col">Size</th><th scope="col">State</th><th scope="col"><span className="cc-fridge-visually-hidden">Open</span></th></tr></thead>
      <tbody>
        {members.map((member) => <tr key={member.path} aria-current={member.path === current || undefined}>
          <td className="cc-fridge-path">{member.path}</td>
          <td>{formatBytes(member.size)}</td>
          <td>{memberState(member)}{member.pinned ? ' · Pinned' : ''}</td>
          <td>{item.kind === 'media' && <button type="button" className="cc-button cc-button--ghost" aria-label={`Open ${member.path}`} onClick={() => setCurrent(member.path)}>Open</button>}</td>
        </tr>)}
      </tbody>
    </table>
    {next && <button type="button" className="cc-button cc-button--ghost" onClick={() => loadMore(next)}>Show more files</button>}
  </div>;
}

function Shares({ item }) {
  const [grants, setGrants] = useState(null);
  const [grantee, setGrantee] = useState('');
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/grants`);
      setGrants(res.grants || []);
    } catch (err) {
      setError(problem(err));
    }
  }, [item.library_id]);

  useEffect(() => { load(); }, [load]);

  const submit = async (event) => {
    event.preventDefault();
    const cleaned = grantee.trim();
    if (!cleaned) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const body = { grantee: cleaned };
      if (days) body.expires_in_days = Number(days);
      const created = await commonsRequest(`/fridge/library/${encodeURIComponent(item.library_id)}/grants`, {
        method: 'POST',
        body,
      });
      setGrantee('');
      setNotice(`Granted read access to ${created.grantee_name || created.grantee_user_id}.`);
      await load();
    } catch (err) {
      if (err?.code === 'not_found') setError('No Commons member matched that email, username, or ID.');
      else if (err?.code === 'invalid_request') setError('Enter another Commons member (not yourself).');
      else setError(problem(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (grant) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await commonsRequest(
        `/fridge/library/${encodeURIComponent(item.library_id)}/grants/${encodeURIComponent(grant.grant_id)}`,
        { method: 'DELETE' },
      );
      setNotice(`Revoked access for ${grant.grantee_name || grant.grantee_user_id}.`);
      await load();
    } catch (err) {
      setError(problem(err));
    } finally {
      setBusy(false);
    }
  };

  return <section className="cc-fridge-shares" aria-label={`Share ${libraryTitle(item.label)}`}>
    <h3 className="cc-fridge-subheading">Scoped access · {libraryTitle(item.label)}</h3>
    <p className="cc-account-muted">
      Granted members can browse and stream this library through Cozy Commons without accessing your Drive, keys, or other libraries. Revoking takes effect immediately.
    </p>
    <form className="cc-fridge-share-form" onSubmit={submit}>
      <label>
        <span>Member email, username, or ID</span>
        <input
          type="text"
          value={grantee}
          onChange={(e) => setGrantee(e.target.value)}
          placeholder="friend@example.com or @username"
          disabled={busy}
          required
        />
      </label>
      <label>
        <span>Expiration</span>
        <select value={days} onChange={(e) => setDays(e.target.value)} disabled={busy}>
          <option value="">Never expires</option>
          <option value="7">7 days</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
        </select>
      </label>
      <button type="submit" className="cc-button cc-button--primary" disabled={busy || !grantee.trim()}>
        Grant access
      </button>
    </form>
    {notice && <p role="status" className="cc-notice">{notice}</p>}
    {error && <p role="alert" className="cc-notice cc-notice--error">{error}</p>}
    {grants === null ? !error && <p role="status" className="cc-account-muted">Loading grants…</p>
      : grants.length === 0 ? <p className="cc-account-muted">Private to you — no other members have access.</p>
        : <ul className="cc-account-connections">
          {grants.map((grant) => <li key={grant.grant_id} className="cc-account-connection">
            <div>
              <strong>{grant.grantee_name || grant.grantee_user_id}</strong>
              <span className="cc-account-muted">
                {grant.expires_at ? ` · Expires ${grant.expires_at.slice(0, 10)}` : ' · Never expires'}
              </span>
            </div>
            <button
              type="button"
              className="cc-button cc-button--ghost"
              disabled={busy}
              aria-label={`Revoke ${grant.grantee_name || grant.grantee_user_id}`}
              onClick={() => revoke(grant)}
            >
              Revoke
            </button>
          </li>)}
        </ul>}
  </section>;
}

function Library({ onLabels }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [sharing, setSharing] = useState(null);
  const [notice, setNotice] = useState('');
  const ticket = useTickets();

  const load = useCallback(async () => {
    setError('');
    try {
      const listed = (await commonsRequest('/fridge/library')).items || [];
      setItems(listed);
      onLabels(Object.fromEntries(listed.map((entry) => [entry.library_id, libraryTitle(entry.label)])));
    } catch (err) { setError(problem(err)); }
  }, [onLabels]);
  useEffect(() => { load(); }, [load]);

  const openSite = async (item) => {
    setNotice('');
    try { if (!(await openEntry(ticket, item))) setNotice(NO_CONTENT_ORIGIN); } catch (err) { setNotice(problem(err)); }
  };
  const chosen = items?.find((entry) => entry.library_id === selected);
  const sharedTarget = items?.find((entry) => entry.library_id === sharing && !entry.shared);

  return <section className="cc-account-section" aria-labelledby="fridge-library-heading">
    <h2 id="fridge-library-heading">Library</h2>
    {notice && <p role="status" className="cc-notice">{notice}</p>}
    {error && <p role="alert" className="cc-notice cc-notice--error">{error} <button type="button" className="cc-button cc-button--ghost" onClick={load}>Retry</button></p>}
    {items === null ? !error && <p role="status" className="cc-account-muted">Loading your library…</p>
      : items.length === 0 ? <p className="cc-account-muted">Nothing published yet. Run <code>fridge publish</code> on a machine to add something.</p>
        : <ul className="cc-account-connections">
          {items.map((item) => <li key={item.library_id} className="cc-account-connection">
            <div>
              <strong>{libraryTitle(item.label)}</strong>
              <span className="cc-account-muted">
                {' '}· {KINDS[item.kind] || item.kind} · {formatBytes(item.bytes)} · {item.member_count} {item.member_count === 1 ? 'file' : 'files'}
                {item.shared ? ` · Shared${item.owner_name ? ` by ${item.owner_name}` : ''}` : ''}
              </span>
            </div>
            <div className="cc-fridge-actions">
              {!item.shared && <button type="button" className="cc-button cc-button--ghost" aria-expanded={sharing === item.library_id}
                aria-label={`${sharing === item.library_id ? 'Hide sharing for' : 'Share'} ${libraryTitle(item.label)}`}
                onClick={() => setSharing((value) => (value === item.library_id ? null : item.library_id))}>
                Share</button>}
              <button type="button" className="cc-button cc-button--secondary" aria-expanded={selected === item.library_id}
                aria-label={`${selected === item.library_id ? 'Hide' : 'Browse'} ${libraryTitle(item.label)}`}
                onClick={() => setSelected((value) => (value === item.library_id ? null : item.library_id))}>
                {selected === item.library_id ? 'Hide' : 'Browse'}</button>
            </div>
          </li>)}
        </ul>}
    {sharedTarget && <Shares key={`share-${sharedTarget.library_id}`} item={sharedTarget} />}
    {chosen && <Members key={chosen.library_id} item={chosen} ticket={ticket} onOpenEntry={openSite} />}
  </section>;
}

export default function FridgeLibrary() {
  const { status } = useCommonsIdentity();
  const [labels, setLabels] = useState({});
  const [error, setError] = useState('');
  useEffect(() => {
    document.body.classList.add('cc-account-body');
    const previous = document.title;
    document.title = 'Fridge · Cozy Commons';
    return () => { document.body.classList.remove('cc-account-body'); document.title = previous; };
  }, []);
  const signIn = async () => {
    setError('');
    try { await signInToCommons('/fridge'); } catch (err) { setError(err?.message || 'Could not start sign-in.'); }
  };
  return <div className="cc-page cc-account-page">
    <SiteHeader product="Fridge" to="/fridge" onSignIn={null} />
    <main id="fridge-main">
      <h1>Your fridge</h1>
      {status === 'loading' ? <p role="status" className="cc-account-muted">Loading…</p>
        : status === 'signed-out' ? <section className="cc-account-section">
          <p>Sign in to open what you published from your freezer.</p>
          <button type="button" className="cc-button cc-button--primary" onClick={signIn}>Continue with Google</button>
          {error && <p className="cc-notice cc-notice--error" role="alert">{error}</p>}
        </section>
          : <><Library onLabels={setLabels} /><FridgeCache labels={labels} /><FridgeMetrics /></>}
    </main>
  </div>;
}
