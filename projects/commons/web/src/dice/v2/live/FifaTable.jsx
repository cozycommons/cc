import React, { useId, useState } from 'react';
import { PlayerAvatar } from '../components/Primitives.jsx';

const routes = [
  ['M96 62 Q160 132 205 145', 'M58 93 Q87 145 58 196', 'M96 43 Q148 25 202 43', 'M96 79 Q132 177 202 225'],
  ['M96 228 Q160 158 205 145', 'M58 197 Q87 145 58 94', 'M96 211 Q132 113 202 65', 'M96 247 Q148 265 202 247'],
];

export default function FifaTable({ roster, names, avatars, play, disabled, onRecord }) {
  const prefix = useId();
  const mirror = roster.leftPlayers.includes(play.thrower_id);
  const defenders = mirror ? roster.rightPlayers : roster.leftPlayers;
  const throwers = mirror ? roster.leftPlayers : roster.rightPlayers;
  const [kicker, setKicker] = useState(play.fifa?.kicker_id === defenders[1] ? 1 : 0);
  const swap = () => setKicker(1 - kicker);
  const record = (finish, roles) => onRecord({
    outcome: 'fifa',
    fifa: { finish, kicker_id: defenders[kicker], ...roles },
  });
  const place = (id, index, label, onClick) => (
    <button key={id} className="dv-place" data-slot={index} disabled={disabled} data-origin={index === kicker}
      aria-label={index === kicker ? `Swap kicker to ${names[defenders[1 - kicker]]}` : `${names[id]} ${label}`} onClick={onClick}>
      <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={33} />
      <span className="dv-truncate">{names[id]}</span>
      <em>{label}</em>
    </button>
  );
  return (
    <>
      <div className="dv-arena" data-mirror={mirror}>
        <svg viewBox="0 0 300 290" preserveAspectRatio="none" aria-hidden="true">
          <rect x="32" y="24" width="236" height="242" rx="9" fill="#eaf1ef" stroke="#bccdc9" strokeWidth="2" />
          <path d="M150 24V266M32 145H268" stroke="#c5d7d3" strokeDasharray="5 5" strokeWidth="1.5" />
          <path d="M33 36V253" stroke="#7ea9d2" strokeWidth="5" />
          <path d="M267 36V253" stroke="#d79b82" strokeWidth="5" />
          {routes[kicker].map((d, i) => {
            const color = i < 2 ? '#326b9f' : '#b35535';
            const tip = prefix + i;
            return (
              <g key={d} stroke={color} fill="none" strokeLinecap="round">
                <marker id={tip} orient="auto" markerWidth="6" markerHeight="8" refX="5" refY="4">
                  <path d="M1 1 L5 4 L1 7" strokeWidth="1.3" strokeLinejoin="round" />
                </marker>
                <path d={d} strokeWidth="2.6" markerEnd={`url(#${tip})`} />
              </g>
            );
          })}
        </svg>
        {defenders.map((id, i) => i === kicker
          ? place(id, i, 'Kicker ⇄', swap)
          : place(id, i, 'Catch +1', () => record('kick_catch', { catcher_id: id })))}
        {throwers.map((id, i) => place(id, i + 2, 'Save', () => record('goal_saved', { saver_id: id })))}
        <button className="dv-place dv-net" aria-label="Goal +1" disabled={disabled} onClick={() => record('goal')}>Goal<em>+1</em></button>
      </div>
      <div className="dv-kicks">
        <button onClick={swap} disabled={disabled}>{names[defenders[kicker]]} kicking ⇄</button>
        <button onClick={() => record('no_catch')} disabled={disabled}>No catch</button>
      </div>
    </>
  );
}
