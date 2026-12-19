import React from 'react';
import { PlayerAvatar } from '../components/Primitives.jsx';

const OUTCOMES = ['miss', 'caught', 'point', 'sink', 'self_sink', 'fifa', 'invalid'];

const ROWS = [
  ['Throws', (stats) => OUTCOMES.reduce((sum, outcome) => sum + (stats.outcomes?.[outcome] || 0), 0)],
  ['Points', (stats) => stats.outcomes?.point || 0],
  ['Sinks', (stats) => stats.outcomes?.sink || 0],
  ['Self-sinks', (stats) => stats.outcomes?.self_sink || 0],
  ['Table catches', (stats) => stats.table_catches || 0],
  ['FIFA goals', (stats) => stats.fifa_goals || 0],
  ['FIFA catches', (stats) => stats.fifa_catches || 0],
  ['FIFA saves', (stats) => stats.fifa_saves || 0],
];

export default function PlayerStatsTable({ roster, names, avatars, playerStats }) {
  return (
    <div className="dv-list">
      <table className="dv-stats">
        <colgroup><col />{roster.all.map((id) => <col key={id} />)}</colgroup>
        <thead>
          <tr>
            <td />
            {roster.all.map((id) => (
              <th key={id} scope="col" data-team={roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam}>
                <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={32} />
                <span className="dv-truncate block">{names[id]}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROWS.map(([label, read]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              {roster.all.map((id) => {
                const value = read(playerStats[id] || {});
                return <td key={id} className="dv-num" data-zero={value === 0}>{value}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
