import React from 'react';
import { Link } from 'react-router-dom';
import { imageVariantUrl } from '../../imageUpload.js';
import { dayLabel, joinNames, plural, shortNames } from '../format.js';
import { sinksBy, upsetGap } from '../homeStats.js';
import { AvatarPair } from './Primitives.jsx';

function matchNotes(game) {
  const total = (field) => (game.players || []).reduce((sum, player) => sum + sinksBy(game, player)[field], 0);
  const notes = [];
  if (Math.min(game.team1_score, game.team2_score) === 0) notes.push('shutout');
  if (upsetGap(game) > 0) notes.push('upset');
  if (total('sinks')) notes.push(plural(total('sinks'), 'sink'));
  if (total('selfSinks')) notes.push(plural(total('selfSinks'), 'self-sink'));
  if (!game.ranked) notes.push('unranked');
  const text = notes.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function MatchRow({ game, photo }) {
  const notes = matchNotes(game);
  const names = shortNames(Object.fromEntries((game.players || []).map((player) => [player.user_id, player.display_name])));
  const teams = [[1, game.team1_score, game.team2_score], [2, game.team2_score, game.team1_score]];
  return (
    <Link to={`/dice/game/${game.id}`} className="dv-match dv-row-group">
      <div className="dv-match-teams">
        {teams.map(([number, score, otherScore]) => {
          const players = (game.players || []).filter((player) => player.team === number);
          return (
            <div key={number} className="dv-match-team" data-won={score > otherScore}>
              <AvatarPair players={players} size={24} />
              <span className="dv-truncate">{joinNames(players.map((player) => names[player.user_id]))}</span>
              <span className="dv-num">{score}</span>
            </div>
          );
        })}
        {notes && <p className="dv-match-meta">{notes}</p>}
      </div>
      {photo && <img src={imageVariantUrl(photo.image_url, 'thumb')} alt="" loading="lazy" className="dv-match-photo" />}
    </Link>
  );
}

function groupByDay(games) {
  const days = new Map();
  for (const game of games) {
    const label = dayLabel(game.played_at || game.created_at);
    if (!days.has(label)) days.set(label, []);
    days.get(label).push(game);
  }
  return [...days];
}

export default function MatchList({ games, photos = [] }) {
  const photoByGame = Object.fromEntries(
    photos.filter((photo) => photo.game_id && photo.image_url).reverse().map((photo) => [photo.game_id, photo]),
  );
  return (
    <div className="dv-stack-md">
      {groupByDay(games).map(([label, dayGames]) => (
        <div key={label}>
          <h3 className="dv-day">{label}</h3>
          <div className="dv-list">
            {dayGames.map((game) => <MatchRow key={game.id} game={game} photo={photoByGame[game.id]} />)}
          </div>
        </div>
      ))}
    </div>
  );
}
