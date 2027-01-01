import React from 'react';

const PIPS_FIVE = [[14, 14], [30, 14], [22, 22], [14, 30], [30, 30]];
const PIPS_THREE = [[14, 14], [22, 22], [30, 30]];

function Die({ fill, pip, pips, className }) {
  return (
    <svg className={className} viewBox="0 0 44 44" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="38" height="38" rx="9" fill={fill} stroke="#02020A" strokeWidth="2.6" />
      <rect x="6" y="6" width="32" height="32" rx="6" stroke="rgba(255,255,255,.3)" strokeWidth="1.2" />
      {pips.map(([cx, cy]) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="3.4" fill={pip} />)}
    </svg>
  );
}

export default function DiceBackBurst({ team, teamLabel }) {
  const teamColor = team === 'clay' ? '#B0512E' : '#4F77A8';
  return (
    <div className="dv-db" aria-hidden="true">
      <div className="dv-db-wash" />
      {Array.from({ length: 18 }, (_, j) => {
        const angle = (j / 18) * Math.PI * 2;
        const radius = 96 + (j % 4) * 26;
        return (
          <i
            key={j}
            className="dv-db-spark"
            style={{
              '--x': `${Math.round(Math.cos(angle) * radius * 1.4)}px`,
              '--y': `${Math.round(Math.sin(angle) * radius * 0.95)}px`,
              background: j % 3 === 0 ? teamColor : j % 2 ? '#F4CB68' : '#02020A',
              animationDuration: `${1200 + j * 24}ms`,
            }}
          />
        );
      })}
      <Die className="dv-db-die dv-db-die-l" fill="#FFF8E7" pip="#02020A" pips={PIPS_FIVE} />
      <Die className="dv-db-die dv-db-die-r" fill={teamColor} pip="#FFF8E7" pips={PIPS_THREE} />
      <div className="dv-db-stamp">
        <div className="dv-db-word">Dice back</div>
        <div className="dv-db-sub">{teamLabel} keep the dice</div>
      </div>
    </div>
  );
}
