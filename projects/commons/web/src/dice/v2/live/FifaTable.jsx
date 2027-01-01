import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { PlayerAvatar } from '../components/Primitives.jsx';

function buildRoutes(kickRight, kTop) {
  const kx = kickRight ? 204 : 96;
  const tx = kickRight ? 98 : 202;
  const ky = kTop ? 58 : 242;
  const sx = kickRight ? 250 : 50;
  const scx = kickRight ? 210 : 90;
  return {
    goal: `M${kx} ${ky} Q150 ${kTop ? 132 : 168} ${tx} 150`,
    catch: `M${sx} ${kTop ? 102 : 198} Q${scx} 150 ${sx} ${kTop ? 198 : 102}`,
    s0: `M${kx} ${ky} Q150 ${kTop ? 26 : 124} ${tx} 54`,
    s1: `M${kx} ${ky} Q150 ${kTop ? 176 : 274} ${tx} 246`,
    none: `M${kx} ${ky} Q150 180 150 326`,
  };
}

export default function FifaTable({ roster, names, avatars, play, disabled, motion = true, onRecord }) {
  const prefix = useId();
  const arenaRef = useRef(null);
  const flyingRef = useRef(false);
  const throwerOnLeft = roster.leftPlayers.includes(play.thrower_id);
  const kickRight = throwerOnLeft;
  const defenders = throwerOnLeft ? roster.rightPlayers : roster.leftPlayers;
  const secondDefenderId = defenders[1];
  const [kickerIndex, setKickerIndex] = useState(play.fifa?.kicker_id === secondDefenderId ? 1 : 0);

  useEffect(() => {
    setKickerIndex(play.fifa?.kicker_id === secondDefenderId ? 1 : 0);
  }, [play.id, play.fifa?.kicker_id, secondDefenderId]);

  const kickerId = defenders[kickerIndex];
  const otherDefenderId = defenders[1 - kickerIndex];
  const swap = () => setKickerIndex((prev) => 1 - prev);

  const kickerTeam = kickRight ? roster.rightTeam : roster.leftTeam;
  const throwerTeam = kickRight ? roster.leftTeam : roster.rightTeam;
  const dc = kickerTeam === 'clay' ? '#B0512E' : '#4F77A8';
  const tc = throwerTeam === 'clay' ? '#B0512E' : '#4F77A8';
  const kTop = kickerIndex === 0;
  const routes = buildRoutes(kickRight, kTop);

  const finishRecord = (finish, roles, routeKey) => {
    const payload = {
      outcome: 'fifa',
      fifa: { finish, kicker_id: kickerId, ...roles },
    };
    const arena = arenaRef.current;
    const pathEl = arena?.querySelector(`[data-route="${routeKey}"]`);
    const canAnimate = motion
      && arena
      && pathEl
      && typeof pathEl.getTotalLength === 'function'
      && typeof pathEl.getPointAtLength === 'function'
      && typeof window.requestAnimationFrame === 'function'
      && arena.getBoundingClientRect().width > 0;

    if (!canAnimate || flyingRef.current) {
      onRecord(payload);
      return;
    }

    flyingRef.current = true;
    const length = pathEl.getTotalLength();
    const die = document.createElement('i');
    die.className = 'dv-fly-die';
    arena.append(die);
    arena.querySelectorAll('[data-route]').forEach((el) => {
      if (el !== pathEl) el.style.opacity = '0.16';
    });
    const start = performance.now();
    const step = (now) => {
      const progress = Math.min(1, Math.max(0, (now - start) / 280));
      const pt = pathEl.getPointAtLength(length * progress);
      die.style.left = `${pt.x / 3}%`;
      die.style.top = `${pt.y / 3}%`;
      die.style.transform = `rotate(${progress * 380}deg) scale(${1 + 0.45 * Math.sin(progress * Math.PI)})`;
      if (progress < 1) {
        window.requestAnimationFrame(step);
      } else {
        die.remove();
        flyingRef.current = false;
        onRecord(payload);
      }
    };
    window.requestAnimationFrame(step);
  };

  const markerDef = `${prefix}-d`;
  const markerThr = `${prefix}-t`;

  const renderSlot = (id, isLeft, isTop) => {
    const team = isLeft ? roster.leftTeam : roster.rightTeam;
    const style = {
      [isLeft ? 'left' : 'right']: 0,
      [isTop ? 'top' : 'bottom']: 0,
    };
    if (id === kickerId) {
      return (
        <button
          key={id}
          type="button"
          className="dv-pt dv-pt-kick"
          data-team={team}
          style={style}
          disabled={disabled}
          aria-label={`Swap kicker to ${names[otherDefenderId]}`}
          onClick={swap}
        >
          <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={28} />
          <span className="dv-truncate">{names[id]}</span>
          <em>kicked ⇄</em>
        </button>
      );
    }
    if (id === otherDefenderId) {
      return (
        <button
          key={id}
          type="button"
          className="dv-pt dv-pt-catch"
          data-team={team}
          style={style}
          disabled={disabled}
          aria-label={`${names[id]} Catch +1`}
          onClick={() => finishRecord('kick_catch', { catcher_id: id }, 'catch')}
        >
          <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={28} />
          <span className="dv-truncate">{names[id]}</span>
          <em>caught +1</em>
        </button>
      );
    }
    const routeKey = isTop ? 's0' : 's1';
    return (
      <button
        key={id}
        type="button"
        className="dv-pt"
        data-team={team}
        style={style}
        disabled={disabled}
        aria-label={`${names[id]} Save`}
        onClick={() => finishRecord('goal_saved', { saver_id: id }, routeKey)}
      >
        <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={28} />
        <span className="dv-truncate">{names[id]}</span>
        <em>saved</em>
      </button>
    );
  };

  return (
    <div className="dv-fifa-wrap">
      <div ref={arenaRef} className="dv-arena">
        <svg viewBox="0 0 300 300" preserveAspectRatio="none" fill="none" aria-hidden="true">
          <defs>
            <marker id={markerDef} viewBox="0 0 8 8" refX="6" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M1.5 1.5L6.5 4L1.5 6.5" stroke={dc} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </marker>
            <marker id={markerThr} viewBox="0 0 8 8" refX="6" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M1.5 1.5L6.5 4L1.5 6.5" stroke={tc} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </marker>
          </defs>
          <rect x="42" y="24" width="216" height="252" rx="10" fill="var(--sunk)" stroke="var(--line)" vectorEffect="non-scaling-stroke" />
          <path d="M44 36V264" stroke={roster.leftTeam === 'clay' ? '#B0512E' : '#4F77A8'} strokeWidth="4.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          <path d="M256 36V264" stroke={roster.rightTeam === 'clay' ? '#B0512E' : '#4F77A8'} strokeWidth="4.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          <path d="M150 24V276" stroke="var(--input)" strokeDasharray="5 5" vectorEffect="non-scaling-stroke" />
          <path data-route="goal" d={routes.goal} stroke={dc} strokeWidth="2.5" strokeLinecap="round" strokeDasharray="2 5" markerEnd={`url(#${markerDef})`} vectorEffect="non-scaling-stroke" />
          <path data-route="catch" d={routes.catch} stroke={dc} strokeWidth="2.5" strokeLinecap="round" strokeDasharray="2 5" markerEnd={`url(#${markerDef})`} vectorEffect="non-scaling-stroke" />
          <path data-route="s0" d={routes.s0} stroke={tc} strokeWidth="2.5" strokeLinecap="round" strokeDasharray="2 5" markerEnd={`url(#${markerThr})`} vectorEffect="non-scaling-stroke" />
          <path data-route="s1" d={routes.s1} stroke={tc} strokeWidth="2.5" strokeLinecap="round" strokeDasharray="2 5" markerEnd={`url(#${markerThr})`} vectorEffect="non-scaling-stroke" />
          <path data-route="none" d={routes.none} />
        </svg>
        {roster.leftPlayers.map((id, i) => renderSlot(id, true, i === 0))}
        {roster.rightPlayers.map((id, i) => renderSlot(id, false, i === 0))}
        <button
          type="button"
          className="dv-pt dv-pt-goal"
          style={kickRight ? { left: 0 } : { right: 0 }}
          disabled={disabled}
          aria-label="Goal +1"
          onClick={() => finishRecord('goal', {}, 'goal')}
        >
          Goal<em>+1</em>
        </button>
        <button
          type="button"
          className="dv-pt dv-pt-swap"
          style={kickRight ? { right: 0 } : { left: 0 }}
          disabled={disabled}
          onClick={swap}
        >
          <span>
            <ArrowUpDown size={14} aria-hidden="true" /> {names[otherDefenderId]}
          </span>
          <em>kicked</em>
        </button>
      </div>
      <button type="button" className="dv-sub-btn dv-no-catch" disabled={disabled} onClick={() => finishRecord('no_catch', {}, 'none')}>
        No catch
      </button>
    </div>
  );
}
