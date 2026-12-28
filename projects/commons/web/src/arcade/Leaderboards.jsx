import React, {useEffect, useState} from 'react';
import {Link} from 'react-router-dom';
import {Swords, Trophy} from 'lucide-react';
import {otherName} from './ArcadeName.jsx';
import PlayerCharacter from './PlayerCharacter.jsx';
import {clock} from './RunHistory';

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

function Avatar({base, player}) {
  return <PlayerCharacter url={player.character_url} size={24}>
    {base ? <img className="portal-board-avatar" src={base + player.avatar} alt="" width="24" height="24" loading="lazy" />
      : <span className="portal-board-avatar" aria-hidden="true" />}
  </PlayerCharacter>;
}

function Name({player}) {
  const realName = otherName(player.real_name, player.name);
  const title = [realName, player.username && '@' + player.username].filter(Boolean).join(' ');
  const content = <>{player.name}{realName && <>{' '}<small>{realName}</small></>}</>;
  return <span className="portal-board-name" title={title || undefined}>
    {player.username
      ? <Link className="portal-board-link" to={`/arcade/profile/${encodeURIComponent(player.username)}`}>{content}</Link>
      : content}
  </span>;
}

function Board({game, rows, size, scope, avatarBase}) {
  const {title, goal, empty} = BOARDS[game];
  const outside = rows.length > size;
  return <section className="portal-board" data-mode={game} aria-label={`${title} leaderboard`}>
    <h3>{title} <small>{goal}</small></h3>
    {rows.length ? <ol>
      {rows.map((row, index) => <li key={index} data-me={row.me || undefined} data-gap={outside && index === rows.length - 1 || undefined}
        aria-current={row.me ? 'true' : undefined}>
        <span className="portal-board-place">{row.place}</span>
        <Avatar base={avatarBase} player={row} />
        {row.me ? <span className="portal-board-name"><Link className="portal-board-link" to="/arcade/profile">You</Link></span> : <Name player={row} />}
        <strong>{score(game, row)}</strong>
      </li>)}
    </ol> : <p>{scope === 'friends' ? 'Play a friend in a 2P room to compare.' : empty}</p>}
  </section>;
}

function played(iso, now) {
  const elapsed = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (elapsed < 3600) return 'Today';
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}

export function HeadToHead({rivals, avatarBase, now = Date.now()}) {
  return <section className="portal-panel" aria-labelledby="portal-rivals">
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
  return <>
    <section className="portal-panel" aria-labelledby="portal-leaderboards">
      <h2 id="portal-leaderboards"><Trophy />Leaderboards
        <span className="portal-scope" role="group" aria-label="Leaderboard players">
          {SCOPES.map(([id, label]) => <button key={id} type="button" aria-pressed={scope === id}
            onClick={() => setScope(id)}>{label}</button>)}
        </span>
      </h2>
      {error ? <div className="portal-panel-body"><p role="alert">{error}</p></div> :
        !boards || boards.scope !== scope ? <div className="portal-panel-body"><p role="status">Loading…</p></div> :
          <div className="portal-boards">
            {modes.map(game => <Board key={game} game={game} rows={boards.boards[game] || []} size={boards.size}
              scope={scope} avatarBase={avatarBase} />)}
          </div>}
    </section>
    {rivals && <HeadToHead rivals={rivals} avatarBase={avatarBase} />}
  </>;
}
