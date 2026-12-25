import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Crosshair, Search, Swords, Trophy, UserCheck, X} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {otherName} from './ArcadeName.jsx';
import PlayerCharacter from './PlayerCharacter.jsx';
import {clock} from './RunHistory';
import './arcade-hub-polish.css';

export const BOARD_MODES = ['sprint', 'marathon', 'battle'];
const BOARDS = {
  sprint: {title: 'Sprint', goal: 'Fastest 40 lines', empty: 'No 40-line finishes yet.'},
  marathon: {title: 'Marathon', goal: 'Highest score', empty: 'No Marathon scores yet.'},
  battle: {title: 'Battle', goal: 'Rank and stars', empty: 'No Battle ranks yet.'},
};
const SCOPES = [['everyone', 'Everyone'], ['friends', 'Friends']];

function stars(halfStars) {
  return `${halfStars / 2}★`;
}

function score(game, row) {
  if (game === 'sprint') return clock(row.best_time_ms);
  if (game === 'marathon') return <>{row.best_score.toLocaleString()}{row.best_level != null && <small> Lv {row.best_level}</small>}</>;
  return <>Rank {row.rank} <small>{stars(row.half_stars)}</small></>;
}

function matchesPlayer(row, query) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const label = `${row.me ? 'you' : ''} ${row.name || ''} ${row.real_name || ''} ${row.username || ''}`.toLowerCase();
  return terms.every(term => label.includes(term));
}

function Avatar({base, player}) {
  return <PlayerCharacter url={player.character_url} size={24}>
    {base ? <img className="portal-board-avatar" src={base + player.avatar} alt="" width="24" height="24" loading="lazy" />
      : <span className="portal-board-avatar" aria-hidden="true" />}
  </PlayerCharacter>;
}

function Name({player}) {
  const realName = otherName(player.real_name, player.name);
  const title = [realName, player.username && '@' + player.username].filter(Boolean).join(' ');
  return <span className="portal-board-name" title={title || undefined}>
    {player.name}{realName && <>{' '}<small>{realName}</small></>}
  </span>;
}

function Board({game, rows, size, scope, avatarBase, query, onlyMe, spotlight}) {
  const {title, goal, empty} = BOARDS[game];
  const filtering = onlyMe || Boolean(query.trim());
  const visible = rows.filter(row => (!onlyMe || row.me) && matchesPlayer(row, query));
  const outside = !filtering && rows.length > size;
  const emptyText = onlyMe
    ? 'No rank recorded yet.'
    : query.trim()
      ? 'No matching players.'
      : scope === 'friends'
        ? 'Play a friend in a 2P room to compare.'
        : empty;
  return <section className="portal-board" data-mode={game} aria-label={`${title} leaderboard`}>
    <h3>{title} <small>{goal}</small></h3>
    {visible.length ? <ol>
      {visible.map((row, index) => <li key={index} data-me={row.me || undefined}
        data-spotlight={row.me && spotlight ? 'true' : undefined}
        data-gap={outside && index === visible.length - 1 || undefined}
        aria-current={row.me ? 'true' : undefined}>
        <span className="portal-board-place">{row.place}</span>
        <Avatar base={avatarBase} player={row} />
        {row.me ? <span className="portal-board-name">You</span> : <Name player={row} />}
        <strong>{score(game, row)}</strong>
      </li>)}
    </ol> : <p>{emptyText}</p>}
  </section>;
}

function played(iso, now) {
  const elapsed = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (elapsed < 3600) return 'Today';
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}

export function HeadToHead({rivals, avatarBase, now = Date.now()}) {
  return <section className="portal-panel portal-panel--leaderboards commons-theme arcade-hub-surface" data-theme="light" aria-labelledby="portal-rivals">
    <h2 id="portal-rivals"><Swords />Head-to-head</h2>
    {rivals.length ? <ol className="portal-rivals">
      {rivals.map((rival, index) => <li key={index}>
        <Avatar base={avatarBase} player={rival} />
        <Name player={rival} />
        <strong>{rival.wins}–{rival.losses}{rival.draws > 0 && `–${rival.draws}`}</strong>
        <time dateTime={rival.last_played_at}>{played(rival.last_played_at, now)}</time>
      </li>)}
    </ol> : <div className="portal-panel-body"><p>Play a friend in a 2P room to start a record.</p></div>}
  </section>;
}

export default function Leaderboards({request, modes, avatarBase}) {
  const [scope, setScope] = useState('everyone');
  const [boards, setBoards] = useState(null);
  const [rivals, setRivals] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [onlyMe, setOnlyMe] = useState(false);
  const [spotlight, setSpotlight] = useState(false);
  const panelRef = useRef(null);
  const spotlightTimer = useRef(null);

  useEffect(() => {
    let cancelled = false;
    request('leaderboards?scope=' + scope).then(value => {if (!cancelled) setBoards(value);})
      .catch(err => {if (!cancelled) setError(err.message);});
    return () => {cancelled = true;};
  }, [request, scope]);

  useEffect(() => {
    let cancelled = false;
    request('head-to-head').then(value => {if (!cancelled) setRivals(value.rivals);})
      .catch(err => {if (!cancelled) setError(err.message);});
    return () => {cancelled = true;};
  }, [request]);

  useEffect(() => () => {if (spotlightTimer.current) clearTimeout(spotlightTimer.current);}, []);

  const readyBoards = boards && boards.scope === scope ? boards : null;
  const hasAnyRows = useMemo(
    () => Boolean(readyBoards && modes.some(game => (readyBoards.boards[game] || []).length > 0)),
    [readyBoards, modes],
  );
  const hasMe = useMemo(
    () => Boolean(readyBoards && modes.some(game => (readyBoards.boards[game] || []).some(row => row.me))),
    [readyBoards, modes],
  );

  const highlightMe = useCallback(() => {
    setQuery('');
    setSpotlight(true);
    if (spotlightTimer.current) clearTimeout(spotlightTimer.current);
    spotlightTimer.current = setTimeout(() => setSpotlight(false), 2000);
    requestAnimationFrame(() => {
      const target = panelRef.current?.querySelector('li[data-me]');
      if (!target || typeof target.scrollIntoView !== 'function') return;
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      target.scrollIntoView({block: 'nearest', behavior: reduced ? 'auto' : 'smooth'});
    });
  }, []);

  const visibleRivals = useMemo(
    () => (rivals && query.trim() ? rivals.filter(rival => matchesPlayer(rival, query)) : rivals),
    [rivals, query],
  );

  return <>
    <section ref={panelRef} className="portal-panel portal-panel--leaderboards commons-theme arcade-hub-surface" data-theme="light" aria-labelledby="portal-leaderboards">
      <h2 id="portal-leaderboards"><Trophy />Leaderboards
        <span className="portal-scope" role="group" aria-label="Leaderboard players">
          {SCOPES.map(([id, label]) => <Button key={id} type="button" size="sm" variant="outline" aria-pressed={scope === id}
            onClick={() => setScope(id)}>{label}</Button>)}
        </span>
      </h2>
      {error ? <div className="portal-panel-body"><p role="alert">{error}</p></div> :
        !readyBoards ? <div className="portal-panel-body"><p role="status">Loading…</p></div> : <>
          {hasAnyRows && <div className="leaderboard-toolbar">
            <div className="leaderboard-search-wrap">
              <Search size={14} className="arcade-hub-search-icon" aria-hidden="true" />
              <Input
                type="search"
                aria-label="Filter players"
                placeholder="Filter players"
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape' && query) {
                    event.preventDefault();
                    setQuery('');
                  }
                }}
              />
              {query && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="arcade-hub-clear-btn"
                  aria-label="Clear player filter"
                  onClick={() => setQuery('')}
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              )}
            </div>
            {hasMe && <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="leaderboard-tool-btn"
                aria-pressed={onlyMe}
                onClick={() => setOnlyMe(value => !value)}
              >
                <UserCheck size={14} aria-hidden="true" />
                Only me
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="leaderboard-tool-btn"
                aria-label="Highlight your row"
                onClick={highlightMe}
              >
                <Crosshair size={14} aria-hidden="true" />
                Find me
              </Button>
            </>}
          </div>}
          <div className="portal-boards">
            {modes.map(game => <Board key={game} game={game} rows={readyBoards.boards[game] || []} size={readyBoards.size}
              scope={scope} avatarBase={avatarBase} query={query} onlyMe={onlyMe} spotlight={spotlight} />)}
          </div>
        </>}
    </section>
    {visibleRivals && <HeadToHead rivals={visibleRivals} avatarBase={avatarBase} />}
  </>;
}
