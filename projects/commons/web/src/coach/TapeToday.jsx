import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Play } from 'lucide-react';
import { formatMapTitle } from './coachMaps.js';
import MechanicsCard from './MechanicsCard.jsx';
import { valueOf } from './TapeWeek.jsx';
import { comparisonText } from './tapeEvidence.js';

function HabitPicture({ habit, reel }) {
  const height = habit.id === 'rate-head_height';
  const sample = reel?.clips.find(c => !c.metrics_json?.height_difference && Number.isFinite(c.metrics_json?.sight_v_deg));
  const offset = height && sample ? sample.metrics_json.sight_v_deg : 0;
  const y = 76 - Math.sign(offset) * Math.min(52, Math.abs(offset) * 14);
  const x = habit.id === 'mech-h' ? 230 : 176;
  return (
    <svg className="loop-picture" viewBox="0 0 320 210" role="img" aria-label={height ? 'Crosshair relative to the head line' : habit.label}>
      <rect width="320" height="210" fill="var(--muted)" />
      <rect width="150" height="210" fill="var(--commons-track)" />
      <g fill="var(--foreground)">
        <circle cx="168" cy="76" r="13" />
        <rect x="155" y="90" width="26" height="70" rx="8" />
        <text x="16" y="195" fontSize="11">Wall edge</text>
      </g>
      <path d="M20 76H300" stroke="var(--chart-4)" strokeWidth="2" strokeDasharray="5 4" />
      <text x="230" y="67" fill="var(--foreground)" fontSize="12" fontWeight="bold">head line</text>
      <path transform={`translate(${x},${y})`} d="M-11 0H-4 M4 0H11 M0 -11V-4 M0 4V11" stroke="var(--coach-terra)" strokeWidth="3" />
      {!!offset && <g fill="var(--foreground)">
        <path d={`M193 76h6m-3 0V${y}m-3 0h6`} stroke="currentColor" strokeWidth="1.5" />
        <text x="204" y={offset < 0 ? y + 4 : y - 6} fontSize="12">
          R{sample.round_num + 1} · {Math.abs(offset).toFixed(1)}° {offset < 0 ? 'low' : 'high'}
        </text>
      </g>}
    </svg>
  );
}

function HabitWhy({ habit, shots }) {
  if (habit.id === 'rate-head_height' && shots) {
    const pct = ([k, n]) => Math.round(100 * k / n);
    return <>First shots hit the head {pct(shots.on)}% of the time at head height and {pct(shots.off)}% off the line ({comparisonText(shots.p, shots.on[1] + shots.off[1])}).</>;
  }
  if (!habit.n) return <>No untied games to compare.</>;
  if (habit.games && habit.you === habit.lobby) return <>You matched the lobby across {habit.n} fights.</>;
  return habit.games
    ? <>Across {habit.n} fights, you were {valueOf(Math.abs(habit.you - habit.lobby))} percentage points {habit.you < habit.lobby ? 'below' : 'above'} the lobby.</>
    : <>You trailed the lobby in {habit.worse} of {habit.n} games without ties.</>;
}

export default function TapeToday({ week, habit, reel, choose, watch, library }) {
  const [drill, setDrill] = useState(false);
  function pick(event, id) {
    const menu = event.currentTarget.closest('details');
    menu.open = false;
    menu.querySelector('summary').focus();
    choose(id);
    setDrill(false);
  }
  const height = habit.id === 'rate-head_height';
  const goal = height ? Math.max(50, Math.ceil(habit.lobby)) : habit.lobby;
  const max = Math.max(habit.domain[1], habit.you, habit.lobby, goal);
  const position = v => `${max > 0 ? Math.max(0, Math.min(100, (100 * v) / max)) : 0}%`;
  const count = reel?.clips.length;
  const action = height ? 'While you walk, keep your crosshair on a head-height line along door tops and box edges.' : habit.action;
  return (
    <Card className="tape-loop">
      <div className="loop-heading">
        <h2>Your habit this week</h2>
        {week.habits.length > 1 && (
          <details className="loop-choices" onKeyDown={event => {
            if (event.key === 'Escape') {
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary').focus();
            }
          }} onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }}>
            <summary>Change habit</summary>
            <div>
              {week.habits.map(item => (
                <Button key={item.id} variant="ghost" aria-pressed={habit.id === item.id} onClick={event => pick(event, item.id)}>
                  {item.label}
                </Button>
              ))}
              <Button variant="outline" onClick={event => pick(event, null)}>Use Tape’s pick</Button>
            </div>
          </details>
        )}
      </div>
      <h3>{habit.label}</h3>
      <div className="loop-today">
        <div>
          <div className="loop-number">
            <b>{valueOf(habit.you, habit.unit)}</b>
            <span>{habit.games ? 'of your fights' : 'median'} · lobby {valueOf(habit.lobby, habit.unit)} · goal {valueOf(goal, habit.unit)}</span>
          </div>
          <div className="loop-meter" aria-hidden="true">
            <b style={{ width: position(habit.you) }} /><i style={{ left: position(habit.lobby) }} /><em style={{ left: position(goal) }} />
          </div>
          <div className="loop-scale">
            <span>0{habit.unit}</span><span>▲ you {valueOf(habit.you)} · │ lobby {valueOf(habit.lobby)} · ┃ goal {valueOf(goal)}</span><span>{valueOf(max, habit.unit)}</span>
          </div>
          <small className="loop-proof">{comparisonText(habit.p, habit.n)} {habit.games ? 'fights' : 'games without ties'}</small>
          <p className="loop-do">{action}</p>
          <p className="loop-why"><b>Why</b> · <HabitWhy habit={habit} shots={week.height_shots} /></p>
          <div className="loop-actions">
            {count ? (
              <Button className="loop-watch" onClick={watch}><Play />Watch your {count} {count === 1 ? 'clip' : 'clips'} · ~{count * 5} s</Button>
            ) : <Button variant="outline" onClick={library}>Find replays</Button>}
            <Button variant="outline" aria-expanded={drill} onClick={() => setDrill(!drill)}>Drill · 5 min Deathmatch</Button>
          </div>
          {drill && <p className="loop-do">Play five minutes of Deathmatch. {height ? 'Pick a head-height edge before each swing. Check where your crosshair lands before you shoot.' : action} Check your next ranked game in Week.</p>}
        </div>
        <HabitPicture habit={habit} reel={reel} />
      </div>
    </Card>
  );
}

export function TapeLab({ matches, maps, navigate, sandbox }) {
  const [tool, setTool] = useState('');
  const games = matches.filter(m => m.study_summary_json?.mechanics?.metrics?.length);
  return (
    <Card className="tape-loop">
      <h2>Lab</h2>
      <div className="loop-cards loop-lab">
        <Button variant="outline" aria-expanded={tool === 'flash'} onClick={() => setTool(tool === 'flash' ? '' : 'flash')}>Flash Lab<small>Throw, score and save KAY/O flashes per map</small></Button>
        <Button variant="outline" onClick={() => navigate('playbooks')}>Lineups<small>Your saved lineups and drift checks</small></Button>
        <Button variant="outline" onClick={() => navigate('maps')}>Map study<small>3D maps, holds, callouts</small></Button>
        <Button variant="outline" aria-expanded={tool === 'mechanics'} onClick={() => setTool(tool === 'mechanics' ? '' : 'mechanics')}>All mechanics<small>The full card for each game</small></Button>
      </div>
      {tool === 'flash' && (
        <div className="loop-actions">
          {!maps.length && 'No 3D maps installed.'}
          {maps.map(m => <Button key={m.map_id} variant="outline" onClick={() => sandbox(m)}>{m.display_name}</Button>)}
        </div>
      )}
      {tool === 'mechanics' && (!games.length ? <p>Analyze a replay on an installed map to see your mechanics.</p> :
        games.map((game, i) => (
          <details key={game.match_id} open={i === 0}>
            <summary>{[game.played_at?.slice(0, 10), game.map_id ? formatMapTitle(game.map_id) : '', game.agent].filter(Boolean).join(' · ')}</summary>
            <MechanicsCard mechanics={game.study_summary_json.mechanics} defaultOpen />
          </details>
        ))
      )}
    </Card>
  );
}
