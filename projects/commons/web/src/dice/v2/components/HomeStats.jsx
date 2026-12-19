import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { profilePath } from '../../anonymous.js';
import { imageVariantUrl } from '../../imageUpload.js';
import { dayLabel, joinNames, plural, rankLabel } from '../format.js';
import { rankingsPreview, recentForm, teamOf, winningTeam } from '../homeStats.js';
import { AvatarPair, PlayerAvatar } from './Primitives.jsx';

const MAX_PIPS = 10;
const MAX_CUPS = 8;
const MAX_SESSION_ROWS = 6;

function signed(value) {
  return `${value < 0 ? '−' : '+'}${Math.abs(Math.round(value))}`;
}

function ResultPips({ results, label }) {
  return (
    <span className="dv-results" role="img" aria-label={label}>
      {results.map((won, index) => <i key={index} data-result={won === undefined ? 'out' : won ? 'won' : 'lost'} />)}
    </span>
  );
}

function matchHeadline(game, names) {
  const winner = winningTeam(game);
  const side = (team) => joinNames(teamOf(game, team).map((player) => names[player.user_id]));
  const high = Math.max(game.team1_score, game.team2_score);
  const low = Math.min(game.team1_score, game.team2_score);
  return `${side(winner)} beat ${side(3 - winner)} ${high}–${low}`;
}

function leaderDetails(leaders) {
  const details = [];
  if (leaders.length === 1 && leaders[0].ratings.length > 0) details.push(`${signed(leaders[0].eloChange)} Elo`);
  const sinks = leaders.reduce((sum, player) => sum + player.sinks, 0);
  if (sinks) details.push(plural(sinks, 'sink'));
  return details.join(', ');
}

export function SessionRecap({ session, names, photo }) {
  const [showsAll, setShowsAll] = useState(false);
  const { games, players, leaders, closestGame } = session;
  const headlineGame = leaders.length === 0 ? closestGame : null;
  const headlinePlayers = headlineGame ? teamOf(headlineGame, winningTeam(headlineGame)) : leaders;
  const details = leaderDetails(leaders);
  const isLong = players.length > MAX_SESSION_ROWS && !showsAll;
  const rows = isLong ? players.slice(0, MAX_SESSION_ROWS - 1) : players;
  const gridGames = games.slice(-MAX_PIPS);
  const headline = headlineGame
    ? <Link to={`/dice/game/${headlineGame.id}`}>{matchHeadline(headlineGame, names)}</Link>
    : `${joinNames(leaders.map((player) => names[player.user_id]))} went ${leaders[0].wins}–${leaders[0].losses}`;

  return (
    <section className="dv-recap" aria-label="Last session">
      {photo && (
        <Link to={`/dice/game/${photo.game_id}`} className="dv-recap-photo" aria-label="Open the match in this photo">
          <img src={imageVariantUrl(photo.image_url, 'display')} alt={photo.body || ''} />
        </Link>
      )}
      <div className="dv-recap-body">
        <p className="dv-recap-when">{dayLabel(session.startedAt)}, {plural(games.length, 'game')}</p>
        <div className="dv-recap-lead">
          <AvatarPair players={headlinePlayers} size={44} />
          <div className="dv-row-body">
            <h2>{headline}</h2>
            {details && <p>{details}</p>}
          </div>
        </div>
        {games.length > 1 && (
          <ul className="dv-recap-players">
            {rows.map((player) => (
              <li key={player.user_id}>
                <span className="dv-truncate">{names[player.user_id]}</span>
                <ResultPips
                  results={gridGames.map((game) => player.results[game.id])}
                  label={`${player.wins} won, ${player.losses} lost`}
                />
                <span className="dv-num" aria-hidden="true">{player.wins}–{player.losses}</span>
              </li>
            ))}
          </ul>
        )}
        {isLong && (
          <button type="button" className="dv-recap-more" onClick={() => setShowsAll(true)}>
            Show all {players.length} players
          </button>
        )}
      </div>
    </section>
  );
}

function Sparkline({ values }) {
  const [width, height, inset] = [120, 30, 4];
  const low = Math.min(...values);
  const range = Math.max(...values) - low || 1;
  const points = values.map((value, index) => [
    inset + (index / (values.length - 1)) * (width - inset * 2),
    height - inset - ((value - low) / range) * (height - inset * 2),
  ]);
  const [endX, endY] = points.at(-1);
  return (
    <svg className="dv-spark" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <polyline points={points.map((point) => point.join(',')).join(' ')} />
      <circle cx={endX} cy={endY} r="3.5" />
    </svg>
  );
}

function Cups({ count, spilled = false }) {
  return (
    <span className="dv-cups" data-spilled={spilled} aria-hidden="true">
      {Array.from({ length: Math.min(count, MAX_CUPS) }, (_, index) => (
        <svg key={index} viewBox="0 0 12 14"><path d="M1 1h10l-1.6 12H2.6z" /></svg>
      ))}
    </span>
  );
}

function StatTile({ to, tone, label, value, unit, players, names, children }) {
  return (
    <Link to={to} className="dv-tile" data-tone={tone}>
      <span className="dv-tile-label">{label}</span>
      <span className="dv-tile-value"><b className="dv-num">{value}</b> {unit}</span>
      <span className="dv-tile-art">{children}</span>
      <span className="dv-tile-who">
        <AvatarPair players={players} size={24} />
        <span className="dv-truncate">{joinNames(players.map((player) => names[player.user_id]))}</span>
      </span>
    </Link>
  );
}

function sinkUnit(players) {
  return players.length > 1 ? 'each' : `in ${plural(players[0].wins + players[0].losses, 'game')}`;
}

function UpsetRow({ upset: { game, gap }, names }) {
  return (
    <Link to={`/dice/game/${game.id}`} className="dv-row">
      <AvatarPair players={teamOf(game, winningTeam(game))} size={32} />
      <span className="dv-row-body">
        <span className="dv-small block">Biggest upset</span>
        <span className="dv-row-title block">{matchHeadline(game, names)}</span>
        <span className="dv-small block">Rated {gap} Elo lower going in</span>
      </span>
    </Link>
  );
}

function MatchupRow({ matchup, names, viewerId }) {
  const { left, right, leftWins, rightWins } = matchup;
  const isViewers = left.user_id === viewerId;
  const content = (
    <>
      <span className="dv-small block">{isViewers ? 'Who you play most' : 'Most played matchup'}</span>
      <span className="dv-matchup-sides">
        <PlayerAvatar id={left.user_id} name={left.display_name} url={left.avatar_url} size={32} />
        <span className="dv-row-title dv-truncate">{isViewers ? 'You' : names[left.user_id]}</span>
        <span className="dv-num">{leftWins}–{rightWins}</span>
        <span className="dv-row-title dv-truncate">{names[right.user_id]}</span>
        <PlayerAvatar id={right.user_id} name={right.display_name} url={right.avatar_url} size={32} />
      </span>
      <span className="dv-matchup-bar" aria-hidden="true"><i style={{ flexGrow: leftWins }} /><i style={{ flexGrow: rightWins }} /></span>
    </>
  );
  const to = isViewers ? profilePath(right.user_id) : profilePath(left.user_id);
  return to ? <Link to={to} className="dv-row dv-matchup">{content}</Link> : <div className="dv-row dv-matchup">{content}</div>;
}

export function Storylines({ title, stories, names, viewerId }) {
  const { streak, climb, sinks, selfSinks, upset, matchup } = stories;
  const tiles = [
    streak && (
      <StatTile key="streak" to="/dice/ranks?tab=streaks" tone="gold" label="Win streak" value={streak.value} unit="in a row" players={streak.players} names={names}>
        <ResultPips results={Array(Math.min(streak.value, MAX_PIPS)).fill(true)} label={plural(streak.value, 'win')} />
      </StatTile>
    ),
    climb && (
      <StatTile key="climb" to="/dice/ranks" tone="plain" label="Biggest climb" value={signed(climb.value)} unit="Elo" players={climb.players} names={names}>
        <Sparkline values={climb.players[0].ratings} />
      </StatTile>
    ),
    sinks && (
      <StatTile key="sinks" to="/dice/ranks?tab=sinks" tone="blue" label="Most sinks" value={sinks.value} unit={sinkUnit(sinks.players)} players={sinks.players} names={names}>
        <Cups count={sinks.value} />
      </StatTile>
    ),
    selfSinks && (
      <StatTile key="selfSinks" to="/dice/ranks?tab=sinks" tone="clay" label="Most self-sinks" value={selfSinks.value} unit={sinkUnit(selfSinks.players)} players={selfSinks.players} names={names}>
        <Cups count={selfSinks.value} spilled />
      </StatTile>
    ),
  ].filter(Boolean);
  if (tiles.length === 0 && !upset && !matchup) return null;
  return (
    <section className="dv-section" aria-label={title}>
      <h2 className="dv-h2">{title}</h2>
      {tiles.length > 0 && <div className="dv-tiles">{tiles}</div>}
      {(upset || matchup) && (
        <div className="dv-list dv-story-rows">
          {matchup && <MatchupRow matchup={matchup} names={names} viewerId={viewerId} />}
          {upset && <UpsetRow upset={upset} names={names} />}
        </div>
      )}
    </section>
  );
}

export function RankingsPreview({ rows, games, names, viewerId }) {
  const { rows: shown, gap } = rankingsPreview(rows, viewerId);
  return (
    <div className="dv-list">
      {shown.map((row) => {
        const form = recentForm(games, row.user_id);
        const isViewer = row.user_id === viewerId;
        const content = (
          <>
            <span className="dv-num dv-rank">{rankLabel(row)}</span>
            <PlayerAvatar id={row.user_id} name={row.display_name} url={row.avatar_url} size={32} />
            <span className="dv-row-body">
              <span className="dv-row-title dv-truncate block">{row.display_name}</span>
              {isViewer && gap && gap.elo > 0 && (
                <span className="dv-small block">{gap.elo} {gap.isAhead ? 'ahead of' : 'behind'} {names[gap.neighbor.user_id]}</span>
              )}
            </span>
            {form.length > 0 && (
              <ResultPips results={form.map(({ won }) => won)} label={`Last ${plural(form.length, 'game')}: ${form.map(({ won }) => (won ? 'won' : 'lost')).join(', ')}`} />
            )}
            <span className="dv-num dv-row-value">{Math.round(row.elo_rating)}</span>
          </>
        );
        const to = profilePath(row.user_id);
        return to
          ? <Link key={row.user_id} to={to} className="dv-row" data-self={isViewer}>{content}</Link>
          : <div key={row.user_id} className="dv-row">{content}</div>;
      })}
    </div>
  );
}
