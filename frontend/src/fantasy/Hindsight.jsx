import React, { useId, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { Activity, ArrowRight, Clover, TriangleAlert } from 'lucide-react';
import { demo } from './hindsight.js';
import './hindsight.css';

const signed = n => new Intl.NumberFormat('en', { signDisplay: 'exceptZero', maximumFractionDigits: 1 }).format(n);
const points = n => new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(n);
const timingTone = n => n > 0 ? 'down' : 'up';

export function FantasyViews() {
  return (
    <nav className="fx-history-nav" aria-label="Fantasy views">
      <NavLink to="/fantasy" end>Matchups</NavLink>
      <NavLink to="/fantasy/hindsight" end>Hindsight</NavLink>
    </nav>
  );
}

function Portrait({ player }) {
  return <span className="fx-hist-portrait">
    <span aria-hidden="true">{player.name.split(' ').map(word => word[0]).join('')}</span>
    <img alt="" width="56" height="42" loading="lazy" referrerPolicy="no-referrer"
      src={`https://a.espncdn.com/i/headshots/nba/players/full/${player.id}.png`}
      onLoad={e => { e.currentTarget.dataset.loaded = ''; }} />
  </span>;
}

function Bar({ value, max, tone = 'ink', centered = false }) {
  const extent = Math.abs(value) / max * (centered ? 50 : 100);
  const style = centered
    ? { width: `${extent}%`, left: `${value < 0 ? 50 - extent : 50}%` }
    : { width: `${extent}%` };
  return (
    <span className="fx-hist-bar">
      <span className={`fx-hist-track${centered ? ' fx-hist-track--centered' : ''}`} aria-hidden="true">
        <span className={`fx-hist-fill fx-hist-fill--${tone}`} style={style} />
      </span>
      <b>{centered ? signed(value) : points(value)}</b>
    </span>
  );
}

function TimingByWeek({ rows }) {
  const label = useId();
  const max = Math.max(1, ...rows.map(g => Math.abs(g.timing)));
  const [week, setWeek] = useState(null);
  const game = rows.find(g => g.week === week);
  return (
    <figure className="fx-hist-weeks" aria-labelledby={label}>
      <figcaption id={label}>Opp. vs. usual by week</figcaption>
      <ol>
        {rows.map(g => (
          <li key={g.week}>
            <button type="button" aria-label={`Week ${g.week} vs. ${g.foe}, ${signed(g.timing)} points`}
              aria-pressed={week === g.week} onClick={() => setWeek(week === g.week ? null : g.week)}>
              <b aria-hidden="true">{signed(g.timing)}</b>
              <span className="fx-hist-column" aria-hidden="true">
                <span className={`fx-hist-fill fx-hist-fill--${timingTone(g.timing)}`}
                  style={{ height: `${Math.abs(g.timing) / max * 49}%`, [g.timing > 0 ? 'bottom' : 'top']: '50%' }} />
              </span>
              <small aria-hidden="true">W{g.week}</small>
            </button>
          </li>
        ))}
      </ol>
      <div className="fx-hist-game" aria-live="polite">{game && <>vs. {game.foe} <b>{game.own}–{game.against}</b></>}</div>
    </figure>
  );
}

function Luck() {
  const [sort, setSort] = useState('timing');
  const rows = [...demo.luck].sort((a, b) => sort === 'strength'
    ? b.strength - a.strength
    : sort === 'unlucky' ? b.timing - a.timing : a.timing - b.timing);
  const max = Math.max(1, ...rows.flatMap(r => [Math.abs(r.strength), Math.abs(r.timing)]));
  return <>
    <div className="fx-hist-tools">
      <div className="fx-modes" role="group" aria-label="Rank schedule luck">
        {[['timing', 'Lucky'], ['unlucky', 'Salty'], ['strength', 'Tough draw']].map(([key, label]) =>
          <button key={key} type="button" aria-pressed={sort === key} onClick={() => setSort(key)}>{label}</button>)}
      </div>
      <span className="fx-hist-unit">Pts / wk</span>
    </div>
    <div className="fx-hist-head fx-hist-luck">
      <span>Team</span><span title="Opponent average vs. the league, excluding your game">Opp. strength</span>
      <span title="Your matchup vs. the opponent’s usual scoring">Vs. usual</span>
    </div>
    {rows.map(row => <details key={row.name} className="fx-hist-detail">
      <summary className="fx-hist-luck">
        <b>{row.name}</b>
        <Bar value={row.strength} max={max} centered />
        <Bar value={row.timing} max={max} tone={timingTone(row.timing)} centered />
      </summary>
      <TimingByWeek rows={row.rows} />
    </details>)}
  </>;
}

function Injuries() {
  const max = Math.max(...demo.injuries.map(r => r.missed));
  return <>
    <div className="fx-hist-unit fx-hist-panel-label">Injury games missed</div>
    {demo.injuries.map(row => <details key={row.name} className="fx-hist-detail">
      <summary className="fx-hist-injury">
        <span className="fx-hist-avatars">{row.rows.map(({ player }) => <Portrait key={player.id} player={player} />)}</span>
        <b>{row.name}</b>
        <Bar value={row.missed} max={max} tone="down" />
      </summary>
      <ul className="fx-hist-lines">
        {row.rows.map(({ player, missed }) => <li key={player.id}>
          <Portrait player={player} /><span>{player.name}</span><Bar value={missed} max={max} tone="down" />
        </li>)}
      </ul>
    </details>)}
  </>;
}

function Regrets() {
  const max = Math.max(...demo.regrets.map(r => r.heldPoints));
  return <>
    <div className="fx-hist-unit fx-hist-panel-label">Fantasy points lost</div>
    {demo.regrets.map((row, index) => <details key={`${row.name}-${row.week}`} className="fx-hist-detail" open={index === 0}>
      <summary className="fx-hist-swap">
        <span className="fx-hist-swap-meta"><b>{row.name}</b><small>W{row.week}</small></span>
        <span className="fx-hist-swap-pair">
          <span className="fx-hist-swap-player"><Portrait player={row.drop} /><span>{row.drop.name}</span></span>
          <ArrowRight size={16} aria-label="dropped for" />
          <span className="fx-hist-swap-player"><Portrait player={row.add} /><span>{row.add.name}</span></span>
        </span>
        <strong>{signed(-row.regret)}</strong>
      </summary>
      <div className="fx-hist-compare" aria-label={`Week ${row.week} fantasy points`}>
        <small>Kept · {row.held.length} starts</small><Bar value={row.heldPoints} max={max} tone="ink" />
        <small>Swapped · {row.moved.length} starts</small><Bar value={row.movedPoints} max={max} tone="down" />
      </div>
    </details>)}
  </>;
}

const boards = [
  { key: 'luck', label: 'Luck', Icon: Clover, Panel: Luck },
  { key: 'injuries', label: 'Injuries', Icon: Activity, Panel: Injuries },
  { key: 'regret', label: 'Worst moves', Icon: TriangleAlert, Panel: Regrets },
];

export default function Hindsight() {
  const [board, setBoard] = useState('luck');
  const { Panel, label } = boards.find(item => item.key === board);
  return (
    <div className="fx-hist">
      <header className="fx-header fx-hist-title">
        <h1>Hindsight</h1>
        <span aria-label={`Simulated league results, ${demo.weekCount} weeks`}>Demo · {demo.weekCount} weeks</span>
      </header>
      <div className="fx-hist-awards" role="group" aria-label="Hindsight awards">
        {boards.map(({ key, label: name, Icon }) => (
          <button type="button" key={key} aria-pressed={board === key} onClick={() => setBoard(key)}>
            <Icon aria-hidden="true" size={17} />{name}
          </button>
        ))}
      </div>
      <section className="fx-card fx-hist-board" aria-label={`${label} leaderboard`}><Panel /></section>
    </div>
  );
}
