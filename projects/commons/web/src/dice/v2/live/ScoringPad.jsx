import React, { useLayoutEffect, useRef } from 'react';
import { PlayerAvatar } from '../components/Primitives.jsx';

export default function ScoringPad({
  roster,
  names,
  avatars,
  throwerId,
  heading,
  showHeading = false,
  highlightPlay = null,
  disabled,
  motion = true,
  onShortLow,
  onRecord,
}) {
  const catchRowRef = useRef(null);
  const throwerOnLeft = roster.leftPlayers.includes(throwerId);
  const defenders = throwerOnLeft ? roster.rightPlayers : roster.leftPlayers;
  const defendingTeam = throwerOnLeft ? roster.rightTeam : roster.leftTeam;
  const prevSideRef = useRef(throwerOnLeft);

  useLayoutEffect(() => {
    const prevSide = prevSideRef.current;
    prevSideRef.current = throwerOnLeft;
    if (!motion || prevSide === throwerOnLeft || !catchRowRef.current) return;
    const dx = throwerOnLeft ? 14 : -14;
    Array.from(catchRowRef.current.children).forEach((el, index) => {
      el.animate?.(
        [{ transform: `translateX(${dx}px)`, opacity: 0.25 }, { transform: 'none', opacity: 1 }],
        { duration: 190, delay: index * 30, fill: 'backwards', easing: 'cubic-bezier(.22,.8,.24,1)' },
      );
    });
  }, [throwerOnLeft, motion]);

  const isCurrent = (outcome, catcherId = null) => {
    if (!highlightPlay) return false;
    if (outcome === 'caught') {
      return highlightPlay.outcome === 'caught' && (catcherId ? highlightPlay.catcher_id === catcherId : !highlightPlay.catcher_id);
    }
    return highlightPlay.outcome === outcome;
  };

  return (
    <div className="dv-out">
      {heading && (
        <h2 className={showHeading ? 'dv-pad-heading' : 'dv-sr'}>{heading}</h2>
      )}
      <div className="dv-spec2">
        <button
          type="button"
          className="dv-spec-btn"
          data-now={isCurrent('self_sink') || undefined}
          disabled={disabled}
          onClick={() => onRecord({ outcome: 'self_sink' })}
        >
          Self-sink
        </button>
        <button
          type="button"
          className="dv-spec-btn dv-spec-sink"
          data-now={isCurrent('sink') || undefined}
          disabled={disabled}
          onClick={() => onRecord({ outcome: 'sink' })}
        >
          Sink +1
        </button>
      </div>

      <div ref={catchRowRef} className="dv-catch2">
        {defenders.map((id) => (
          <button
            key={id}
            type="button"
            className="dv-catch-pill"
            data-team={defendingTeam}
            data-now={isCurrent('caught', id) || undefined}
            disabled={disabled}
            onClick={() => onRecord({ outcome: 'caught', catcherId: id })}
          >
            <PlayerAvatar id={id} name={names[id]} url={avatars[id]} size={34} />
            <span className="dv-truncate">
              {names[id]}
              <em>caught</em>
            </span>
          </button>
        ))}
      </div>

      <div className="dv-prim4">
        <button
          type="button"
          className="dv-prim-btn dv-prim-point"
          data-now={isCurrent('point') || undefined}
          disabled={disabled}
          onClick={() => onRecord({ outcome: 'point' })}
        >
          Point <small>+1</small>
        </button>
        <button
          type="button"
          className="dv-prim-btn dv-prim-dead"
          data-now={isCurrent('caught') || undefined}
          disabled={disabled}
          onClick={() => onRecord({ outcome: 'caught' })}
        >
          Dead
        </button>
        <button
          type="button"
          className="dv-prim-btn"
          data-now={isCurrent('miss') || undefined}
          disabled={disabled}
          onClick={() => onRecord({ outcome: 'miss' })}
        >
          Miss
        </button>
        <button
          type="button"
          className="dv-prim-btn dv-prim-short"
          data-now={isCurrent('invalid') || undefined}
          disabled={disabled}
          onClick={onShortLow}
        >
          Short / low
        </button>
      </div>
    </div>
  );
}
