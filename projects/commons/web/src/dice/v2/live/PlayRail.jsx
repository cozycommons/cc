import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { credentialImage } from '../../../credentialImages.js';
import { avatarIdentity, pipPositions } from '../../playerIdentity.js';
import { describePlay, isThrow } from '../format.js';
import { PlayerAvatar } from '../components/Primitives.jsx';

const SPRING = 'cubic-bezier(.2,1.28,.36,1)';

export function CardPhoto({ id, name, url }) {
  const image = credentialImage(url);
  if (image) {
    return <img src={image} alt="" loading="lazy" className="dv-card-img" />;
  }
  const { hue, pips } = avatarIdentity({ user_id: id, display_name: name });
  return (
    <svg viewBox="0 0 24 24" preserveAspectRatio="xMidYMid slice" aria-hidden="true" className="dv-card-img" style={{ background: `hsl(${hue} 34% 38%)` }}>
      {pipPositions[pips].map(([cx, cy]) => (
        <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2.1" fill="#FFF9EE" />
      ))}
    </svg>
  );
}

function leadPlayerId(play) {
  if (play.outcome === 'fifa' && play.fifa) {
    if (play.fifa.finish === 'goal_saved' && play.fifa.saver_id) return play.fifa.saver_id;
    if (play.fifa.finish === 'kick_catch' && play.fifa.catcher_id) return play.fifa.catcher_id;
    if (play.fifa.kicker_id) return play.fifa.kicker_id;
  }
  return play.thrower_id;
}

function outcomeTitle(play, names) {
  if (play.outcome === 'caught') return play.catcher_id ? `${names[play.catcher_id] || 'Player'} caught` : 'Dead';
  if (play.outcome === 'invalid') {
    if (play.characteristics?.length === 2) return 'Short & low';
    return play.characteristics?.[0] === 'low' ? 'Low' : 'Short';
  }
  if (play.outcome === 'fifa') {
    return {
      goal: 'FIFA goal',
      kick_catch: 'FIFA catch',
      goal_saved: 'FIFA save',
      no_catch: 'No catch',
    }[play.fifa?.finish] || 'FIFA';
  }
  return {
    point: 'Point',
    sink: 'Sink',
    self_sink: 'Self-sink',
    miss: 'Miss',
  }[play.outcome] || 'Throw';
}

export default function PlayRail({
  plays,
  roster,
  names,
  fullNames,
  avatars,
  scoreByEventId,
  retossedIds,
  throwerId,
  pendingRetoss,
  diceBack,
  editingPlayId,
  showUpCard,
  canEdit,
  busy,
  motion,
  onEdit,
  onRetoss,
  onFifa,
}) {
  const railRef = useRef(null);
  const trackRef = useRef(null);
  const prevStateRef = useRef({ ids: plays.map((p) => p.id), throwerId });
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);

  const teamOf = (id) => (roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam);

  useLayoutEffect(() => {
    const rail = railRef.current;
    const track = trackRef.current;
    const prev = prevStateRef.current;
    const nextIds = plays.map((p) => p.id);
    prevStateRef.current = { ids: nextIds, throwerId };

    if (!rail || !track) return;

    const added = nextIds.length > prev.ids.length && nextIds[nextIds.length - 1] !== prev.ids[prev.ids.length - 1];
    const removed = nextIds.length < prev.ids.length;
    const picked = !added && !removed && prev.throwerId !== throwerId && prev.throwerId !== '';

    if (editingPlayId) {
      const target = track.querySelector(`[data-play-id="${CSS?.escape ? CSS.escape(editingPlayId) : editingPlayId}"]`);
      if (target) {
        const left = target.offsetLeft - (rail.offsetWidth - target.offsetWidth) / 2;
        if (typeof rail.scrollTo === 'function') {
          rail.scrollTo({ left: Math.max(0, left), behavior: motion ? 'smooth' : 'auto' });
        } else {
          rail.scrollLeft = Math.max(0, left);
        }
      }
      return;
    }

    rail.scrollLeft = rail.scrollWidth;

    if (!motion || typeof track.animate !== 'function') return;
    track.getAnimations?.().forEach((a) => a.cancel());

    const cardWidth = (track.querySelector('.dv-card, .dv-slot')?.offsetWidth || 106) + 8;
    if (added) {
      const latestEl = track.querySelector('[data-latest="true"]');
      const latestPlay = plays[plays.length - 1];
      if (showUpCard) {
        track.animate(
          [{ transform: `translateX(${cardWidth}px)` }, { transform: 'none' }],
          { duration: 420, delay: 140, fill: 'backwards', easing: SPRING },
        );
      }
      latestEl?.animate?.(
        [{ transform: 'scale(1)' }, { transform: 'scale(.93)', offset: 0.25 }, { transform: 'scale(1.04)', offset: 0.6 }, { transform: 'none' }],
        { duration: 280, easing: 'cubic-bezier(.22,.8,.24,1)' },
      );
      latestEl?.querySelector('.dv-stamp')?.animate?.(
        [{ transform: 'scale(2.4) rotate(-30deg)', opacity: 0 }, { transform: 'scale(.88) rotate(12deg)', opacity: 1, offset: 0.6 }, { transform: 'rotate(8deg)', opacity: 1 }],
        { duration: 260, easing: 'cubic-bezier(.22,.8,.24,1)' },
      );
      if (latestPlay && (latestPlay.outcome === 'self_sink' || (latestPlay.outcome === 'caught' && !latestPlay.catcher_id))) {
        latestEl?.animate?.(
          [0, -6, 6, -4, 3, -1, 0].map((x) => ({ transform: `translateX(${x}px)` })),
          { duration: 280, easing: 'ease-out' },
        );
      }
    } else if (removed) {
      track.animate(
        [{ transform: `translateX(${-cardWidth}px)` }, { transform: 'none' }],
        { duration: 340, easing: SPRING },
      );
    } else if (picked) {
      track.querySelector('.dv-card-up')?.animate?.(
        [{ transform: 'scale(.94) translateY(5px)', opacity: 0.65 }, { transform: 'none', opacity: 1 }],
        { duration: 200, easing: SPRING },
      );
    }
  }, [plays, throwerId, editingPlayId, showUpCard, motion]);

  useEffect(() => {
    const rail = railRef.current;
    if (rail && !editingPlayId) rail.scrollLeft = rail.scrollWidth;
  }, [editingPlayId]);

  const throwPlays = plays.filter(isThrow);
  const lastIndex = throwPlays.length - 1;
  const totalVisibleCards = throwPlays.length + (showUpCard ? 1 : 0);
  const placeholders = Math.max(0, 4 - totalVisibleCards);

  const onPointerDown = (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    dragRef.current = { x: event.clientX, scrollLeft: railRef.current?.scrollLeft || 0, moved: false };
  };
  const onPointerMove = (event) => {
    if (!dragRef.current || !railRef.current) return;
    const dx = event.clientX - dragRef.current.x;
    if (Math.abs(dx) > 6) {
      dragRef.current.moved = true;
      suppressClickRef.current = true;
    }
    railRef.current.scrollLeft = dragRef.current.scrollLeft - dx;
  };
  const onPointerUp = () => {
    dragRef.current = null;
    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
  };

  return (
    <div
      ref={railRef}
      className="dv-rail"
      tabIndex={-1}
      aria-label="Throws, newest on the right"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClickCapture={(event) => {
        if (suppressClickRef.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div ref={trackRef} className="dv-track">
        {Array.from({ length: placeholders }, (_, index) => (
          <span key={`slot-${index}`} className="dv-slot" aria-hidden="true" />
        ))}
        {throwPlays.map((play, idx) => {
          const allIdx = plays.indexOf(play);
          const score = scoreByEventId[play.id];
          let prevIdx = allIdx - 1;
          while (prevIdx >= 0 && !scoreByEventId[plays[prevIdx].id]) prevIdx -= 1;
          const previous = scoreByEventId[plays[prevIdx]?.id] || [0, 0];
          const gain = score ? Math.max(score[0] - previous[0], score[1] - previous[1]) : 0;
          const scoringTeam = score?.[0] > previous[0] ? roster.leftTeam : roster.rightTeam;
          const voided = retossedIds.has(play.id);
          const editable = canEdit && !voided;
          const isLatest = idx === lastIndex;
          const leadId = leadPlayerId(play);
          const leadTeam = teamOf(leadId);
          const description = describePlay(play, names);
          const showFifaBtn = isLatest && editable && !pendingRetoss && play.outcome === 'miss' && onFifa;
          const showRetossBtn = isLatest && editable && !pendingRetoss && play.outcome !== 'miss' && onRetoss;
          const overlayPlayerId = play.outcome === 'caught' && play.catcher_id
            ? play.catcher_id
            : play.outcome === 'fifa'
              ? play.thrower_id
              : null;
          const isEditing = editingPlayId === play.id;

          return (
            <article
              key={play.id}
              data-play-id={play.id}
              data-latest={isLatest || undefined}
              data-team={leadTeam}
              data-void={voided || undefined}
              data-editing={isEditing || undefined}
              className="dv-card"
            >
              {!voided && gain > 0 && (
                <span className="dv-stamp" data-team={scoringTeam}>+{gain}</span>
              )}
              <button
                type="button"
                className="dv-card-hit"
                aria-label={description}
                disabled={busy || !editable}
                onClick={() => editable && onEdit?.(play)}
              >
                <span className="dv-pic">
                  <CardPhoto id={leadId} name={fullNames[leadId] || names[leadId]} url={avatars[leadId]} />
                  {overlayPlayerId && (
                    <span className="dv-by">
                      <PlayerAvatar id={overlayPlayerId} name={fullNames[overlayPlayerId] || names[overlayPlayerId]} url={avatars[overlayPlayerId]} size={26} />
                    </span>
                  )}
                </span>
                <span className="dv-cap">
                  <small>{voided ? 'Retossed' : play.outcome === 'fifa' ? `off ${names[play.thrower_id]}` : names[play.thrower_id]}</small>
                  {play.outcome === 'caught' && play.catcher_id ? (
                    <b className="dv-cap-caught">
                      <span>{names[play.catcher_id]}</span> caught
                    </b>
                  ) : (
                    <b>{outcomeTitle(play, names)}</b>
                  )}
                  {!voided && gain > 0 && <span className="dv-sr">+{gain}</span>}
                </span>
              </button>
              {showFifaBtn && (
                <button
                  type="button"
                  className="dv-card-act dv-card-act-gold"
                  disabled={busy}
                  onClick={() => onFifa(play)}
                >
                  + FIFA
                </button>
              )}
              {showRetossBtn && (
                <button
                  type="button"
                  className="dv-card-act"
                  disabled={busy}
                  onClick={() => onRetoss(play)}
                >
                  Retoss
                </button>
              )}
            </article>
          );
        })}

        {showUpCard && throwerId && (
          <div
            className="dv-card dv-card-up"
            data-team={teamOf(throwerId)}
            data-gold={Boolean(diceBack || pendingRetoss) || undefined}
          >
            <span className="dv-card-hit">
              <span className="dv-pic">
                <CardPhoto id={throwerId} name={fullNames[throwerId] || names[throwerId]} url={avatars[throwerId]} />
              </span>
              <span className="dv-cap">
                <small>{pendingRetoss ? 'Retoss' : diceBack ? 'Dice back!' : 'Up'}</small>
                <b>{names[throwerId]}</b>
              </span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
