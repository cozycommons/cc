import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { joinNames } from '../format.js';
import { PlayerAvatar } from './Primitives.jsx';

function ChanceBar({ chance, testChance, leftTeam }) {
  const left = Math.round(chance * 100);
  const testLeft = testChance === null ? null : Math.round(testChance * 100);
  return (
    <div
      className="dv-odds"
      data-flipped={leftTeam === 'clay'}
      role="img"
      aria-label={`Left team has a ${left}% chance to win${testLeft === null ? '' : `, ${testLeft}% by the throw-by-throw odds being tested`}`}
    >
      <span className="dv-sr">Win odds</span>
      <span>{left}%</span>
      <div className="dv-odds-track">
        <i style={{ width: `${left}%` }} />
      </div>
      <span>{100 - left}%</span>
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

export function LiveBoard({
  roster,
  score,
  chance,
  testChance = null,
  names,
  avatars,
  motion = true,
  onClick = null,
}) {
  const boxRef = useRef(null);
  const digitRefs = useRef([]);
  const previous = useRef(score);

  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = score;
    if (!motion || !boxRef.current) return;
    score.forEach((value, index) => {
      if (value === prev[index]) return;
      const digitEl = digitRefs.current[index];
      if (!digitEl || typeof digitEl.animate !== 'function') return;
      if (value < prev[index]) {
        digitEl.animate(
          [{ transform: 'translateY(-8px)', opacity: 0.35 }, { transform: 'none', opacity: 1 }],
          { duration: 220, easing: 'cubic-bezier(.22,.8,.24,1)' },
        );
        return;
      }
      const team = index === 0 ? roster.leftTeam : roster.rightTeam;
      const isClay = team === 'clay';
      digitEl.animate(
        [{ transform: 'scale(.65)' }, { transform: 'scale(1.28) rotate(-3deg)', offset: 0.42 }, { transform: 'none' }],
        { duration: 420, easing: 'cubic-bezier(.22,.8,.24,1)' },
      );
      boxRef.current.animate?.(
        [{ backgroundColor: isClay ? '#FBDFD1' : '#D8E6F5' }, { backgroundColor: '#ffffff' }],
        { duration: 600, easing: 'ease-out' },
      );
      const box = boxRef.current;
      const boxRect = box.getBoundingClientRect();
      const digRect = digitEl.getBoundingClientRect();
      if (!boxRect.width || !digRect.width) return;
      const col = isClay ? '#B0512E' : '#4F77A8';
      const cx = digRect.left + digRect.width / 2 - boxRect.left;
      const cy = digRect.top + digRect.height / 2 - boxRect.top;
      for (let j = 0; j < 10; j += 1) {
        const speck = document.createElement('i');
        speck.className = 'dv-speck';
        speck.style.left = `${cx}px`;
        speck.style.top = `${cy}px`;
        speck.style.background = j % 3 ? col : '#E3AE3F';
        box.append(speck);
        const angle = (j / 10) * Math.PI * 2;
        const radius = 34 + (j % 3) * 10;
        const dx = Math.cos(angle) * radius * 1.2;
        const dy = Math.sin(angle) * radius * 0.78;
        const anim = speck.animate?.(
          [
            { transform: 'scale(.3)', opacity: 0 },
            { transform: `translate(${dx * 0.8}px,${dy * 0.8}px) rotate(150deg)`, opacity: 1, offset: 0.45 },
            { transform: `translate(${dx * 1.15}px,${dy + 14}px) rotate(240deg) scale(.4)`, opacity: 0 },
          ],
          { duration: 580 + j * 14, easing: 'ease-out' },
        );
        if (anim) anim.onfinish = () => speck.remove();
        else speck.remove();
      }
    });
  }, [score, motion, roster.leftTeam, roster.rightTeam]);

  useEffect(() => () => {
    boxRef.current?.querySelectorAll('.dv-speck').forEach((node) => node.remove());
  }, []);

  const leftLabel = joinNames(roster.leftPlayers.map((id) => names[id] || 'Player'));
  const rightLabel = joinNames(roster.rightPlayers.map((id) => names[id] || 'Player'));

  const teamBlock = (ids, label, team) => (
    <div className="dv-team" data-team={team}>
      <span className="dv-duo">
        {ids.map((id) => (
          <PlayerAvatar key={id} id={id} name={names[id]} url={avatars[id]} size={34} />
        ))}
      </span>
      <span className="dv-team-label dv-truncate">{label}</span>
    </div>
  );

  const inner = (
    <>
      <div className="dv-score-line">
        {teamBlock(roster.leftPlayers, leftLabel, roster.leftTeam)}
        <div className="dv-digits">
          <span
            ref={(el) => { digitRefs.current[0] = el; }}
            className="dv-score"
            data-team={roster.leftTeam}
            data-testid={`score-${roster.leftTeam}`}
          >
            {score[0]}
          </span>
          <i className="dv-dash" aria-hidden="true" />
          <span
            ref={(el) => { digitRefs.current[1] = el; }}
            className="dv-score"
            data-team={roster.rightTeam}
            data-testid={`score-${roster.rightTeam}`}
          >
            {score[1]}
          </span>
        </div>
        {teamBlock(roster.rightPlayers, rightLabel, roster.rightTeam)}
      </div>
      {chance !== null && <ChanceBar chance={chance} testChance={testChance} leftTeam={roster.leftTeam} />}
    </>
  );

  if (onClick) {
    return (
      <section
        ref={boxRef}
        className="dv-score-card dv-score-clickable"
        data-left={roster.leftTeam}
        data-right={roster.rightTeam}
        aria-label={`Score ${score[0]} to ${score[1]}`}
      >
        <button
          type="button"
          className="dv-score-trigger"
          aria-label={`Score ${score[0]} to ${score[1]}, open game options`}
          onClick={onClick}
        >
          {inner}
        </button>
      </section>
    );
  }

  return (
    <section
      ref={boxRef}
      className="dv-score-card"
      data-left={roster.leftTeam}
      data-right={roster.rightTeam}
      aria-label={`Score ${score[0]} to ${score[1]}`}
    >
      {inner}
    </section>
  );
}
