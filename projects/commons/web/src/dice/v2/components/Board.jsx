import React, { useLayoutEffect, useRef } from 'react';
import { PlayerAvatar } from './Primitives.jsx';

function ChanceBar({ chance, testChance, leftTeam }) {
  const left = Math.round(chance * 100);
  const testLeft = testChance === null ? null : Math.round(testChance * 100);
  return (
    <div
      className="dv-chance"
      data-flipped={leftTeam === 'clay'}
      role="img"
      aria-label={`Left team has a ${left}% chance to win${testLeft === null ? '' : `, ${testLeft}% by the throw-by-throw odds being tested`}`}
    >
      <span>Win odds</span><b>{left}%</b>
      <span className="dv-chance-track"><i style={{ width: `${left}%` }} /></span>
      <strong>{100 - left}%</strong>
      {testLeft !== null && (
        <span className="dv-chance-test dv-sr">
          <span>{testLeft}%</span>
          <span>Throw by throw, testing</span>
          <span>{100 - testLeft}%</span>
        </span>
      )}
    </div>
  );
}

export function LiveBoard({ roster, score, chance, testChance = null, names, avatars }) {
  const previous = useRef(score);
  const digits = useRef(null);
  useLayoutEffect(() => {
    score.forEach((value, index) => {
      if (value === previous.current[index] + 1) digits.current.children[index].classList.add('dv-gain');
    });
    previous.current = score;
  }, [score]);
  const players = (ids, team) => (
    <div className="dv-team" data-team={team}>
      <div className="dv-avatars">
        {ids.map((id) => <PlayerAvatar key={id} id={id} name={names[id]} url={avatars[id]} size={30} />)}
      </div>
      <div className="dv-team-names">
        {ids.map((id) => <div key={id} className="dv-truncate">{names[id] || 'Player'}</div>)}
      </div>
    </div>
  );
  const digit = (team, value) => (
    <span key={team + value} className="dv-score" data-team={team} data-testid={`score-${team}`}>{value}</span>
  );
  return (
    <section className="dv-live-score" aria-label={`Score ${score[0]} to ${score[1]}`}>
      <div className="dv-score-line">
        {players(roster.leftPlayers, roster.leftTeam)}
        <div ref={digits} className="dv-digits">
          {digit(roster.leftTeam, score[0])}–{digit(roster.rightTeam, score[1])}
        </div>
        {players(roster.rightPlayers, roster.rightTeam)}
      </div>
      {chance !== null && <ChanceBar chance={chance} testChance={testChance} leftTeam={roster.leftTeam} />}
    </section>
  );
}
