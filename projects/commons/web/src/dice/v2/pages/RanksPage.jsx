import React, { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Search } from 'lucide-react';
import { profilePath } from '../../anonymous.js';
import { diceV2Api, useDiceQuery } from '../client.js';
import { AvatarPair, Empty, PlayerAvatar, QueryState, SegmentedControl } from '../components/Primitives.jsx';
import { joinNames, plural, rankLabel } from '../format.js';

const TABS = [
  { value: 'elo', label: 'Players' },
  { value: 'duos', label: 'Duos' },
  { value: 'sinks', label: 'Sinks' },
  { value: 'streaks', label: 'Streaks' },
];

function PlayerRow({ player, rank = null, note, value, isSelf }) {
  const content = (
    <>
      {rank !== null && <span className="dv-num dv-rank">{rank}</span>}
      <PlayerAvatar id={player.user_id} name={player.display_name} url={player.avatar_url} size={40} />
      <span className="dv-row-body">
        <span className="dv-row-title dv-truncate block">{player.display_name}</span>
        {note && <span className="dv-small block">{note}</span>}
      </span>
      <span className="dv-num dv-row-value">{value}</span>
    </>
  );
  const to = profilePath(player.user_id);
  return to
    ? <Link to={to} className="dv-row" data-self={isSelf}>{content}</Link>
    : <div className="dv-row" data-self={isSelf}>{content}</div>;
}

function record(entry) {
  return `${entry.ranked_wins ?? entry.wins ?? 0} won, ${entry.ranked_losses ?? entry.losses ?? 0} lost`;
}

function EloRankings({ auth, viewer }) {
  const [search, setSearch] = useState('');
  const query = useDiceQuery(
    'leaderboards',
    `elo:${viewer}`,
    ({ signal }) => diceV2Api.getEloLeaderboard(250, true, auth.token, { signal }),
  );
  const needle = search.trim().toLowerCase();
  const rows = (query.data || []).filter((row) => String(row.display_name || '').toLowerCase().includes(needle));
  return (
    <>
      <div className="dv-search">
        <Search size={20} />
        <input type="search" className="dv-input" placeholder="Find a player" aria-label="Find a player" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      <QueryState query={query} rows={7} errorTitle="Couldn’t load rankings" isEmpty={rows.length === 0} empty={<Empty title="No one by that name" message="Try part of their first name." />}>
        <div className="dv-list">
          {rows.map((row) => (
            <PlayerRow key={row.user_id} player={row} rank={rankLabel(row)} note={record(row)} value={Math.round(row.elo_rating)} isSelf={row.user_id === viewer} />
          ))}
        </div>
      </QueryState>
    </>
  );
}

function DuoRankings({ auth, viewer }) {
  const isPlayer = Boolean(auth.token && auth.profile);
  const query = useDiceQuery(
    'duos',
    `ladder:${viewer}`,
    ({ signal }) => diceV2Api.getDuoLadder(auth.token, 100, false, { signal }),
    { enabled: isPlayer },
  );
  if (!isPlayer) {
    return (
      <Empty
        title="Sign in to see duos"
        message="Duo ratings show which partners win together."
        action={<button type="button" className="dv-btn dv-btn-primary" onClick={() => auth.signIn()}>Sign in</button>}
      />
    );
  }
  const duos = query.data?.placed || query.data?.duos || [];
  return (
    <QueryState query={query} errorTitle="Couldn’t load duos" isEmpty={duos.length === 0} empty={<Empty title="No ranked duos yet" message="Play 3 ranked games with the same partner to get on the board." />}>
      <div className="dv-list">
        {duos.map((duo) => (
          <div key={duo.duo_id} className="dv-row" data-self={(duo.players || []).some((player) => player.user_id === viewer)}>
            <span className="dv-num dv-rank">{rankLabel(duo)}</span>
            <AvatarPair players={duo.players || []} size={32} />
            <span className="dv-row-body">
              <span className="dv-row-title block">{joinNames((duo.players || []).map((player) => player.display_name))}</span>
              <span className="dv-small block">{record(duo)}</span>
            </span>
            <span className="dv-num dv-row-value">{Math.round(duo.elo_rating)}</span>
          </div>
        ))}
      </div>
    </QueryState>
  );
}

function SinkRankings({ auth, viewer }) {
  const [metric, setMetric] = useState('sinks');
  const query = useDiceQuery(
    'leaderboards',
    `${metric}:${viewer}`,
    ({ signal }) => (metric === 'sinks'
      ? diceV2Api.getSinkLeaderboard(100, auth.token, { signal })
      : diceV2Api.getSelfSinkLeaderboard(100, auth.token, { signal })),
  );
  const rows = query.data || [];
  return (
    <>
      <div className="dv-chips" role="radiogroup" aria-label="Which sinks">
        {[['sinks', 'Sinks'], ['self_sinks', 'Self-sinks']].map(([value, label]) => (
          <button key={value} type="button" role="radio" aria-checked={metric === value} onClick={() => setMetric(value)}>{label}</button>
        ))}
      </div>
      <QueryState query={query} errorTitle="Couldn’t load sinks" isEmpty={rows.length === 0} empty={<Empty title="No sinks yet" message="Someone has to be first." />}>
        <div className="dv-list">
          {rows.map((row, index) => (
            <PlayerRow key={row.user_id} player={row} rank={rankLabel(row, index + 1)} note={row.games_played ? plural(row.games_played, 'game') : null} value={row[metric] ?? 0} isSelf={row.user_id === viewer} />
          ))}
        </div>
      </QueryState>
    </>
  );
}

function StreakRankings({ auth, viewer }) {
  const query = useDiceQuery(
    'summary',
    `stats:${viewer}`,
    ({ signal }) => diceV2Api.getStatsSummary(auth.token, { signal }),
  );
  const streaks = query.data?.active_streaks || [];
  const leaders = query.data?.recorded_leaders || [];
  return (
    <QueryState query={query} errorTitle="Couldn’t load streaks">
      <div className="dv-stack">
        <section className="dv-section">
          <h2 className="dv-h2">On a run</h2>
          {streaks.length === 0 ? (
            <Empty title="No one’s on a streak" message="Win 2 ranked games in a row to start one." />
          ) : (
            <div className="dv-list">
              {streaks.map((row) => (
                <PlayerRow key={row.user_id} player={row} note={`Best ever: ${row.best_streak}`} value={plural(row.current_streak, 'win')} isSelf={row.user_id === viewer} />
              ))}
            </div>
          )}
        </section>
        {leaders.length > 0 && (
          <section className="dv-section">
            <h2 className="dv-h2">Top scorers in live games</h2>
            <div className="dv-list">
              {leaders.slice(0, 12).map((row) => (
                <PlayerRow key={row.user_id} player={row} note={`${plural(row.throws, 'throw')}, ${Math.round(row.table_hit_rate)}% on the table`} value={plural(row.points, 'point')} isSelf={row.user_id === viewer} />
              ))}
            </div>
          </section>
        )}
      </div>
    </QueryState>
  );
}

const PANELS = { elo: EloRankings, duos: DuoRankings, sinks: SinkRankings, streaks: StreakRankings };

export default function RanksPage({ auth, initialTab = 'elo' }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const activeTab = PANELS[requestedTab] ? requestedTab : initialTab;
  const Panel = PANELS[activeTab];

  const selectTab = (tab) => {
    const params = new URLSearchParams(searchParams);
    params.set('tab', tab);
    setSearchParams(params, { replace: true });
  };

  return (
    <div className="dv-stack-md">
      <SegmentedControl ariaLabel="Rankings" value={activeTab} onChange={selectTab} options={TABS} />
      <Panel auth={auth} viewer={auth.user?.id || 'anon'} />
    </div>
  );
}
