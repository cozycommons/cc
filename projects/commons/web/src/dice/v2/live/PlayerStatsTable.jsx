import React from 'react';
import { PlayerAvatar } from '../components/Primitives.jsx';

const OUTCOMES = ['miss', 'caught', 'point', 'sink', 'self_sink', 'fifa', 'invalid'];

const throws = (stats) => OUTCOMES.reduce((sum, outcome) => sum + (stats.outcomes?.[outcome] || 0), 0);
const points = (stats) => (stats.outcomes?.point || 0) + (stats.outcomes?.sink || 0);

const ROWS = [
  ['Points', points],
  ['Throws', throws],
  ['Table %', (stats) => throws(stats) ? `${Math.round(100 * (points(stats) + (stats.outcomes?.caught || 0)) / throws(stats))}%` : '–'],
  ['Misses', (stats) => (stats.outcomes?.miss || 0) + (stats.outcomes?.fifa || 0)],
  ['Catches', (stats) => stats.table_catches || 0],
  ['Dead', (_, id, dead) => dead[id] || 0],
  ['Sinks', (stats) => stats.outcomes?.sink || 0],
  ['Self-sinks', (stats) => stats.outcomes?.self_sink || 0],
  ['FIFA'],
  ['Kicks', (stats) => stats.fifa_kicks || 0],
  ['Goals', (stats) => stats.fifa_goals || 0],
  ['Catches', (stats) => stats.fifa_catches || 0],
  ['Saves', (stats) => stats.fifa_saves || 0],
];

export default function PlayerStatsTable({ roster, names, avatars, playerStats, plays, retossedIds }) {
  const dead = {};
  for (const play of plays) {
    if (play.outcome === 'caught' && !play.catcher_id && !retossedIds.has(play.id)) {
      dead[play.thrower_id] = (dead[play.thrower_id] || 0) + 1;
    }
  }
  return (
    <div className="dv-list">
      <table className="dv-stats">
        <colgroup><col />{roster.all.map((id) => <col key={id} />)}</colgroup>
        <thead>
          <tr>
            <th scope="col">Player</th>
            {roster.all.map((id) => (
              <th key={id} scope="col" data-team={roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam}>
                <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={23} />
                <span className="dv-truncate block">{names[id]}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROWS.map(([label, read], index) => !read ? (
            <tr key={label}><th colSpan={roster.all.length + 1}>{label}</th></tr>
          ) : (
            <tr key={index}>
              <th scope="row">{label}</th>
              {roster.all.map((id) => {
                const value = read(playerStats[id] || {}, id, dead);
                return <td key={id} className="dv-num" data-zero={value === 0}>{value}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
