import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronRight, MoreHorizontal, RotateCcw, X } from 'lucide-react';
import { LiveBoard } from '../components/Board.jsx';
import {
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  Stepper,
  Switch,
} from '../components/Primitives.jsx';
import { describePlay, isThrow, joinNames, shortNames } from '../format.js';
import PlayRail, { CardPhoto } from './PlayRail.jsx';
import PlayerStatsTable from './PlayerStatsTable.jsx';
import RoofConfirmation from './RoofConfirmation.jsx';
import FifaTable from './FifaTable.jsx';
import ScoringPad from './ScoringPad.jsx';
import ThrowArc from './ThrowArc.jsx';
import { nextTurn } from './nextTurn.js';
import DiceBackBurst from './DiceBackBurst.jsx';

import cozyLogo from './cozy.svg';
import diceLogo from './dice.svg';
import './referee.css';

const TOAST_MS = 6000;
const INVALID_CALLS = [
  { label: 'Short', detail: 'Before center', characteristics: ['short'] },
  { label: 'Low', detail: 'Arc too flat', characteristics: ['low'] },
  { label: 'Both', detail: 'Short and low', characteristics: ['short', 'low'] },
];

function readRoster(match) {
  const [leftTeam, rightTeam] = match?.team_order || ['blue', 'clay'];
  const leftPlayers = match?.teams?.[leftTeam] || [];
  const rightPlayers = match?.teams?.[rightTeam] || [];
  return { leftTeam, rightTeam, leftPlayers, rightPlayers, all: [...leftPlayers, ...rightPlayers] };
}

function throwOrderFrom(roster, plays, retossedIds, firstId) {
  const teamOrder = [roster.leftTeam, roster.rightTeam];
  const teams = { [roster.leftTeam]: roster.leftPlayers, [roster.rightTeam]: roster.rightPlayers };
  const checkpoint = plays.findLastIndex((play) => play.kind === 'score_checkpoint');
  const simulated = plays.slice(checkpoint + 1).filter((play) => isThrow(play) && !retossedIds.has(play.id));
  const order = firstId ? [firstId] : [];
  while (order.length < roster.all.length) {
    const last = order.at(-1);
    if (last) simulated.push({ thrower_id: last, outcome: 'miss' });
    const next = last ? nextTurn(teamOrder, teams, simulated).throwerId : null;
    order.push(next && !order.includes(next) ? next : roster.all.find((id) => !order.includes(id)));
  }
  return order;
}

function formatClock(seconds) {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function Celebration({ winningTeam }) {
  const primary = winningTeam === 'clay' ? '#B0512E' : '#4F77A8';
  const palette = [primary, '#E3AE3F', primary, '#02020A'];
  return (
    <div className="dv-confetti" aria-hidden="true">
      {Array.from({ length: 48 }, (_, index) => (
        <i
          key={index}
          style={{
            left: `${(index * 37) % 100}%`,
            background: palette[index % palette.length],
            animationDelay: `${(index * 61) % 520}ms`,
            animationDuration: `${1050 + ((index * 139) % 820)}ms`,
          }}
        />
      ))}
    </div>
  );
}

function LiveHeader({ title, clockText, subtitle, statsOpen, onToggleStats, moreOpen, onToggleMore }) {
  const navigate = useNavigate();
  return (
    <header className="dv-ref-header">
      <button type="button" className="dv-home-btn" aria-label="Back to Play" onClick={() => navigate('/dice')}>
        <img src={cozyLogo} width="30" alt="" />
      </button>
      <span className="dv-brand">
        <img src={diceLogo} width="26" alt="" />
        DICE
      </span>
      <span className="dv-header-meta">
        {title}
        {clockText ? ` · ${clockText}` : ''}
      </span>
      <span className="dv-sr">{subtitle}</span>
      {onToggleStats && (
        <button
          type="button"
          className="dv-stats-btn"
          aria-expanded={statsOpen}
          onClick={onToggleStats}
        >
          <span>Stats</span>
        </button>
      )}
      {onToggleMore && (
        <button
          type="button"
          className="dv-stats-btn dv-dots-btn"
          aria-label="More"
          aria-expanded={moreOpen}
          onClick={onToggleMore}
        >
          <span><MoreHorizontal size={18} aria-hidden="true" /></span>
        </button>
      )}
    </header>
  );
}

function SubPane({ title, onClose, motion, children }) {
  const paneRef = useRef(null);
  const dragRef = useRef(null);

  const onPointerDown = (event) => {
    if (!event.isPrimary) return;
    if (event.target.closest('[role="slider"], button, input, select')) return;
    dragRef.current = { x: event.clientX, y: event.clientY, dx: 0, active: false };
  };

  const onPointerMove = (event) => {
    const drag = dragRef.current;
    const el = paneRef.current;
    if (!drag || !el) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.active && dx > 12 && Math.abs(dx) > Math.abs(dy)) {
      drag.active = true;
    }
    if (!drag.active) return;
    drag.dx = Math.max(0, dx);
    el.style.transform = `translateX(${drag.dx}px) rotate(${drag.dx / 95}deg)`;
  };

  const finishDrag = () => {
    const drag = dragRef.current;
    const el = paneRef.current;
    dragRef.current = null;
    if (!drag || !drag.active || !el) return;
    if (drag.dx > 88) {
      el.style.transform = '';
      onClose();
    } else {
      const from = el.style.transform;
      el.style.transform = '';
      if (motion) {
        el.animate?.(
          [{ transform: from || 'none' }, { transform: 'none' }],
          { duration: 280, easing: 'cubic-bezier(.2,1.28,.36,1)' },
        );
      }
    }
  };

  return (
    <>
      <button type="button" className="dv-backstrip" aria-label="Back to scoring" onClick={onClose} />
      <section
        ref={paneRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="dv-pane dv-sub"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
      >
        <div className="dv-sh">
          <h2>{title}</h2>
          <button type="button" className="dv-cls" aria-label="Close" onClick={onClose}>
            <X size={20} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </div>
        <div className="dv-sub-body">{children}</div>
      </section>
    </>
  );
}

export default function LiveRefereeView({ controller }) {
  const {
    isDemo, loading, busy, error, match, uiHints, leftChance, testOdds, canScore, isJoined, lastToast, clearToast, actions,
  } = controller;

  const [motion, setMotion] = useState(() => {
    try {
      return localStorage.getItem('dice.motion') !== 'off';
    } catch {
      return true;
    }
  });
  const changeMotion = (enabled) => {
    setMotion(enabled);
    try {
      localStorage.setItem('dice.motion', enabled ? 'on' : 'off');
    } catch {
      return;
    }
  };

  const [throwerId, setThrowerId] = useState('');
  const [sub, setSub] = useState(null);
  const [subOrigin, setSubOrigin] = useState(null);
  const [scoreDraft, setScoreDraft] = useState([0, 0]);
  const [editingPlay, setEditingPlay] = useState(null);
  const [editThrowerId, setEditThrowerId] = useState('');
  const [offeringSave, setOfferingSave] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const roster = useMemo(() => readRoster(match), [match]);
  const fullNames = useMemo(() => match?.player_names || {}, [match]);
  const names = useMemo(() => shortNames(fullNames), [fullNames]);
  const suggestedId = uiHints?.suggested_thrower_id;
  const firstPlayerId = roster.all[0];
  const plays = useMemo(() => uiHints?.active_events || match?.events || [], [uiHints?.active_events, match?.events]);
  const latestPlayId = plays.at(-1)?.id;
  const isReady = match?.status === 'ready_to_finish';
  const isCompleted = match?.status === 'completed';

  useEffect(() => {
    const nextId = suggestedId || firstPlayerId;
    if (nextId) setThrowerId(nextId);
  }, [suggestedId, firstPlayerId, latestPlayId]);

  useEffect(() => {
    setOfferingSave(false);
  }, [match?.version]);

  const diceBackHint = Boolean(uiHints?.dice_back);
  const prevDiceBackRef = useRef(diceBackHint);
  const [burstKey, setBurstKey] = useState(null);
  useEffect(() => {
    const was = prevDiceBackRef.current;
    prevDiceBackRef.current = diceBackHint;
    if (diceBackHint && !was && motion) setBurstKey(latestPlayId || 'dice-back');
  }, [diceBackHint, latestPlayId, motion]);
  useEffect(() => {
    if (!burstKey) return undefined;
    const timer = window.setTimeout(() => setBurstKey(null), 2400);
    return () => window.clearTimeout(timer);
  }, [burstKey]);

  useEffect(() => {
    if (!lastToast) return undefined;
    const timer = window.setTimeout(clearToast, TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [lastToast]); // eslint-disable-line react-hooks/exhaustive-deps

  const matchId = match?.id;
  const matchCreatedAt = match?.created_at;
  useEffect(() => {
    if (!matchId || isCompleted) return undefined;
    const startedMs = matchCreatedAt ? Date.parse(matchCreatedAt) : Date.now();
    const baseMs = Number.isFinite(startedMs) ? startedMs : Date.now();
    const sync = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - baseMs) / 1000)));
    sync();
    const timer = window.setInterval(sync, 1000);
    return () => window.clearInterval(timer);
  }, [matchId, matchCreatedAt, isCompleted]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && sub) {
        event.preventDefault();
        if (subOrigin === 'fix' && (sub === 'calls' || sub === 'fifa')) {
          setSubOrigin(null);
          setSub('fix');
        } else {
          setSub(null);
          setSubOrigin(null);
          setEditingPlay(null);
        }
        return;
      }
      if (sub || !canScore || isReady || isCompleted || uiHints?.pending_retoss) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const idx = ['1', '2', '3', '4'].indexOf(event.key);
      const order = throwOrderFrom(roster, plays, new Set(uiHints?.retossed_event_ids || []), throwerId);
      if (idx !== -1 && order[idx]) {
        setThrowerId(order[idx]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sub, subOrigin, canScore, isReady, isCompleted, uiHints?.pending_retoss, uiHints?.retossed_event_ids, roster, plays, throwerId]);

  if (!match) {
    return (
      <div className="dv-ref" data-motion={motion}>
        <LiveHeader title="Live game" />
        <main className="dv-live-main">
          {loading && !error
            ? <LoadingSkeleton rows={5} />
            : <ErrorBanner title="Couldn’t load this game" error={error || 'It may have been deleted.'} onRetry={actions.reload} />}
        </main>
      </div>
    );
  }

  const avatars = match.player_avatars || {};
  const score = [match.score?.[0] ?? 0, match.score?.[1] ?? 0];
  const target = match.projection?.extended_target || match.rules_snapshot?.target_score || 5;
  const winBy = match.rules_snapshot?.win_by || 1;
  const pendingRetoss = uiHints?.pending_retoss || null;
  const retossedIds = new Set(uiHints?.retossed_event_ids || []);
  const playerStats = match.projection?.player_stats || match.projection?.recorded_stats?.players || {};
  const chance = isCompleted ? (score[0] === score[1] ? 0.5 : Number(score[0] > score[1])) : leftChance;
  const testChance = isCompleted ? null : testOdds;
  const teamNames = (ids) => joinNames(ids.map((id) => names[id] || 'Player'));
  const leftNames = teamNames(roster.leftPlayers);
  const rightNames = teamNames(roster.rightPlayers);
  const winningSide = score[0] >= score[1] ? 0 : 1;
  const winningTeam = winningSide === 0 ? roster.leftTeam : roster.rightTeam;
  const winningPlayers = winningSide === 0 ? roster.leftPlayers : roster.rightPlayers;
  const leaders = winningSide === 0 ? leftNames : rightNames;
  const trailers = winningSide === 0 ? rightNames : leftNames;
  const leadingScore = `${Math.max(...score)}–${Math.min(...score)}`;
  const high = Math.max(...score);
  const canManage = isDemo || isJoined;
  const canUndo = Boolean(lastToast?.onUndo) || (canScore && plays.length > 0);

  const closeSub = () => {
    if (subOrigin === 'fix' && (sub === 'calls' || sub === 'fifa')) {
      setSubOrigin(null);
      setSub('fix');
      return;
    }
    setSub(null);
    setSubOrigin(null);
    setEditingPlay(null);
  };

  const closeAllSubs = () => {
    setSub(null);
    setSubOrigin(null);
    setEditingPlay(null);
  };

  const toggleSub = (name) => {
    if (sub === name) {
      closeAllSubs();
    } else {
      setSubOrigin(null);
      setEditingPlay(null);
      setSub(name);
    }
  };

  const thenClose = (fn) => async () => {
    closeAllSubs();
    await fn();
  };

  const recordPlay = (play) => {
    closeAllSubs();
    return actions.recordThrow({
      throwerId,
      ...(pendingRetoss?.event_id ? { replayOf: pendingRetoss.event_id } : {}),
      ...play,
    });
  };

  const runUndo = async () => {
    closeAllSubs();
    if (lastToast?.onUndo) {
      await lastToast.onUndo();
      clearToast();
      return;
    }
    await actions.undo();
  };

  const openEdit = (play, start = 'fix') => {
    setEditingPlay(play);
    setEditThrowerId(play.thrower_id);
    setSubOrigin(null);
    setSub(start);
  };

  const openRoof = () => {
    setEditThrowerId(throwerId || roster.all[0] || '');
    setSubOrigin(null);
    setSub('roof');
  };

  const latestPlay = plays.at(-1);
  let lastPlayText = 'Tap who threw, then what happened';
  if (lastToast?.onUndo) lastPlayText = lastToast.summary;
  else if (latestPlay) lastPlayText = describePlay(latestPlay, names);
  else if (!canScore) lastPlayText = 'No throws yet';

  const throwerName = names[throwerId] || 'Player';
  const diceBack = Boolean(uiHints?.dice_back && !isReady && !isCompleted && throwerId === suggestedId);
  let padHeading = `${throwerName} threw`;
  if (pendingRetoss) padHeading = `${throwerName} retosses`;
  else if (diceBack) padHeading = `Dice back! ${throwerName} threw`;

  const throwPlays = plays.filter(isThrow);
  const editThrowNumber = editingPlay ? throwPlays.findIndex((p) => p.id === editingPlay.id) + 1 : 0;
  const activeCallsThrowerId = subOrigin === 'fix' && editingPlay ? editThrowerId : throwerId;
  const showVictory = !sub && (isReady || isCompleted);
  const showUpCard = canScore && !isReady && !isCompleted;

  const renderThrowerDots = (selectedId, onPick, disabledDots) => {
    const order = throwOrderFrom(roster, plays, retossedIds, selectedId);
    const renderDot = (id) => {
      const team = roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam;
      return (
        <button
          key={id}
          type="button"
          className="dv-fdot"
          data-team={team}
          aria-label={names[id]}
          aria-pressed={selectedId === id}
          disabled={disabledDots}
          onClick={() => onPick(id)}
        >
          <PlayerAvatar id={id} name={fullNames[id] || names[id]} url={avatars[id]} size={40} />
          <span className="dv-fdot-n" aria-hidden="true">{order.indexOf(id) + 1}</span>
        </button>
      );
    };
    return (
      <div className="dv-dots" role="group" aria-label="Thrower">
        {roster.leftPlayers.map(renderDot)}
        <i className="dv-dots-sep" aria-hidden="true" />
        {roster.rightPlayers.map(renderDot)}
      </div>
    );
  };

  return (
    <div
      className="dv-ref"
      data-motion={motion}
      data-busy={busy}
      onClickCapture={(event) => {
        const button = event.target.closest('button');
        if (!motion || !button || button.disabled || typeof button.animate !== 'function') return;
        if (button.closest('.dv-score-clickable, .dv-ref-header, .dv-rail')) return;
        const dead = button.classList.contains('dv-prim-dead');
        button.animate(
          dead
            ? [0, -5, 5, -4, 3, -1, 0].map((x) => ({ transform: `translateX(${x}px)` }))
            : [{ transform: 'scale(.95)' }, { transform: 'scale(1.02)', offset: 0.6 }, { transform: 'none' }],
          { duration: dead ? 250 : 200, easing: 'ease-out' },
        );
      }}
    >
      <LiveHeader
        title={isCompleted ? 'Final score' : `First to ${target}`}
        clockText={isCompleted ? '' : formatClock(elapsedSeconds)}
        subtitle={isDemo ? 'Nothing here is saved' : `First to ${target}, win by ${winBy}, ${match.ranked ? 'ranked' : 'unranked'}`}
        statsOpen={sub === 'stats'}
        onToggleStats={() => toggleSub('stats')}
        moreOpen={sub === 'more'}
        onToggleMore={canManage ? () => toggleSub('more') : null}
      />

      <main className="dv-live-main">
        <LiveBoard
          roster={roster}
          score={score}
          chance={chance}
          testChance={testChance}
          names={names}
          avatars={avatars}
          motion={motion}
          onClick={canManage ? () => toggleSub('more') : null}
        />

        <ErrorBanner error={error} onRetry={actions.reload} />

        <div className="dv-tl">
          <span>{throwPlays.length ? `${throwPlays.length} ${throwPlays.length === 1 ? 'throw' : 'throws'} · swipe` : 'Throws show up here'}</span>
          {canManage && (
            <button type="button" className="dv-undo-btn" disabled={busy || !canUndo} onClick={runUndo}>
              <RotateCcw size={15} aria-hidden="true" />
              Undo
            </button>
          )}
        </div>

        <PlayRail
          plays={plays}
          roster={roster}
          names={names}
          fullNames={fullNames}
          avatars={avatars}
          scoreByEventId={uiHints?.score_by_event_id || {}}
          retossedIds={retossedIds}
          throwerId={throwerId}
          pendingRetoss={pendingRetoss}
          diceBack={diceBack}
          editingPlayId={editingPlay?.id || null}
          showUpCard={showUpCard}
          canEdit={canScore && !isCompleted}
          busy={busy}
          motion={motion}
          onEdit={(play) => openEdit(play, 'fix')}
          onRetoss={(play) => actions.retoss({ targetEventId: play.id, throwerId: play.thrower_id })}
          onFifa={(play) => openEdit(play, 'fifa')}
        />

        <div className="dv-stage" data-open={Boolean(sub)}>
          {showVictory ? (
            <section className="dv-pane dv-win" aria-label={isCompleted ? 'Final score' : 'Winners'}>
              {isReady && motion && <Celebration winningTeam={winningTeam} />}
              <div className="dv-win-hd">
                <span className="dv-k">{isCompleted ? 'Final' : 'Winners'}</span>
              </div>

              <div className="dv-champs">
                {winningPlayers.map((id) => (
                  <div key={id} className="dv-card dv-champ-card" data-team={winningTeam}>
                    <span className="dv-pic">
                      <CardPhoto id={id} name={fullNames[id] || names[id]} url={avatars[id]} />
                    </span>
                    <span className="dv-cap">
                      <b>{names[id]}</b>
                    </span>
                  </div>
                ))}
              </div>

              {isReady && offeringSave ? (
                <>
                  <h2 className="dv-win-title">Play to</h2>
                  <p className="dv-win-note">{score.join('–')} stays · {trailers} throw next</p>
                  <div className="dv-lim">
                    {[high + 1, high + 2, high + 5].map((limit) => (
                      <button
                        key={limit}
                        type="button"
                        className="dv-sub-btn dv-lim-btn"
                        disabled={busy}
                        onClick={() => actions.extendGame(limit)}
                      >
                        Play to {limit}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="dv-sub-btn dv-win-btn" onClick={() => setOfferingSave(false)}>
                    Cancel
                  </button>
                </>
              ) : isReady ? (
                <>
                  <h2 className="dv-win-title">{leaders} win {leadingScore}</h2>
                  {canScore && (
                    <>
                      <button type="button" className="dv-sub-btn dv-sub-ink dv-win-btn" disabled={busy} onClick={actions.finish}>
                        Finish game
                      </button>
                      <button type="button" className="dv-sub-btn dv-sub-danger dv-win-btn" disabled={busy} onClick={() => setOfferingSave(true)}>
                        Offer a save?
                      </button>
                    </>
                  )}
                </>
              ) : (
                <>
                  <h2 className="dv-win-title">
                    {score[0] === score[1] ? `Tied ${leadingScore}` : `${leaders} won ${leadingScore}`}
                  </h2>
                  {isDemo && (
                    <button type="button" className="dv-sub-btn dv-sub-ink dv-win-btn" onClick={actions.reset}>
                      Play again
                    </button>
                  )}
                  {canManage && (
                    <button type="button" className="dv-sub-btn dv-win-btn" disabled={busy} onClick={actions.reopen}>
                      Reopen to fix a call
                    </button>
                  )}
                </>
              )}
            </section>
          ) : (
            <section className="dv-pane dv-pad-card" aria-label="Scoring">
              {canScore ? (
                <>
                  {renderThrowerDots(throwerId, setThrowerId, busy || Boolean(pendingRetoss))}
                  <ScoringPad
                    roster={roster}
                    names={names}
                    avatars={avatars}
                    throwerId={throwerId}
                    heading={padHeading}
                    showHeading={Boolean(pendingRetoss)}
                    disabled={busy}
                    motion={motion}
                    onShortLow={() => {
                      setSubOrigin(null);
                      setSub('calls');
                    }}
                    onRecord={recordPlay}
                  />
                </>
              ) : (
                <div className="dv-watch-box">
                  <p className="dv-watch-note">You’re watching live. Join to keep score.</p>
                  <button type="button" className="dv-sub-btn dv-sub-ink dv-win-btn" disabled={busy} onClick={actions.join}>
                    Keep score
                  </button>
                </div>
              )}
            </section>
          )}

          {sub === 'fifa' && editingPlay && (
            <SubPane title={`${names[editingPlay.thrower_id]} missed · FIFA`} onClose={closeSub} motion={motion}>
              <FifaTable
                roster={roster}
                names={names}
                avatars={avatars}
                play={editingPlay}
                disabled={busy}
                motion={motion}
                onRecord={(play) => thenClose(() => actions.changeThrow({
                  targetEventId: editingPlay.id,
                  throwerId: editingPlay.thrower_id,
                  ...play,
                }))()}
              />
              {editingPlay.fifa && (
                <button
                  type="button"
                  className="dv-sub-btn dv-miss-only"
                  disabled={busy}
                  onClick={thenClose(() => actions.changeThrow({
                    targetEventId: editingPlay.id,
                    throwerId: editingPlay.thrower_id,
                    outcome: 'miss',
                  }))}
                >
                  Miss only
                </button>
              )}
            </SubPane>
          )}

          {sub === 'calls' && (
            <SubPane title={`${names[activeCallsThrowerId]} threw`} onClose={closeSub} motion={motion}>
              <div className="dv-calls">
                {INVALID_CALLS.map(({ label, detail, characteristics }) => (
                  <button
                    key={label}
                    type="button"
                    className="dv-call-btn"
                    aria-label={label}
                    disabled={busy}
                    onClick={() => {
                      if (subOrigin === 'fix' && editingPlay) {
                        thenClose(() => actions.changeThrow({
                          targetEventId: editingPlay.id,
                          throwerId: editThrowerId,
                          outcome: 'invalid',
                          characteristics,
                        }))();
                      } else {
                        recordPlay({ outcome: 'invalid', characteristics });
                      }
                    }}
                  >
                    <ThrowArc characteristics={characteristics} />
                    <span>
                      {label}
                      <small>{detail}</small>
                    </span>
                  </button>
                ))}
              </div>
            </SubPane>
          )}

          {sub === 'fix' && editingPlay && (
            <SubPane title={`Fix throw ${editThrowNumber || ''}`.trim()} onClose={closeAllSubs} motion={motion}>
              {renderThrowerDots(editThrowerId, setEditThrowerId, busy)}
              <ScoringPad
                roster={roster}
                names={names}
                avatars={avatars}
                throwerId={editThrowerId}
                highlightPlay={editThrowerId === editingPlay.thrower_id ? editingPlay : null}
                disabled={busy}
                motion={motion}
                onShortLow={() => {
                  setSubOrigin('fix');
                  setSub('calls');
                }}
                onRecord={(play) => thenClose(() => actions.changeThrow({
                  targetEventId: editingPlay.id,
                  throwerId: editThrowerId,
                  ...play,
                }))()}
              />
              <div className="dv-foot3">
                <button
                  type="button"
                  className="dv-sub-btn dv-sub-gold"
                  disabled={busy}
                  onClick={() => {
                    setSubOrigin('fix');
                    setSub('fifa');
                  }}
                >
                  FIFA
                </button>
                <button
                  type="button"
                  className="dv-sub-btn"
                  disabled={busy || retossedIds.has(editingPlay.id)}
                  onClick={thenClose(() => actions.retoss({
                    targetEventId: editingPlay.id,
                    throwerId: editingPlay.thrower_id,
                  }))}
                >
                  Retoss
                </button>
                <button
                  type="button"
                  className="dv-sub-btn dv-sub-danger"
                  disabled={busy}
                  onClick={thenClose(() => actions.removeMistake(editingPlay.id))}
                >
                  Remove
                </button>
              </div>
            </SubPane>
          )}

          {sub === 'stats' && (
            <SubPane title="Stats" onClose={closeAllSubs} motion={motion}>
              <PlayerStatsTable
                roster={roster}
                names={names}
                avatars={avatars}
                playerStats={playerStats}
                plays={plays}
                retossedIds={retossedIds}
              />
            </SubPane>
          )}

          {sub === 'more' && (
            <SubPane title="More" onClose={closeAllSubs} motion={motion}>
              <div className="dv-menu-list">
                {canScore && (
                  <>
                    <button type="button" className="dv-menu-row" onClick={openRoof}>
                      <span>
                        Off the roof
                        <small>Ends as 0–{target} forfeit</small>
                      </span>
                      <ChevronRight size={18} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="dv-menu-row"
                      onClick={() => {
                        setScoreDraft(score);
                        setSub('score');
                      }}
                    >
                      <span>
                        Fix the score
                        <small>Currently {score.join('–')}</small>
                      </span>
                      <ChevronRight size={18} aria-hidden="true" />
                    </button>
                  </>
                )}
                <div className="dv-menu-row">
                  <span>
                    Ranked
                    <small>{isDemo ? 'Just for show in a demo' : 'Counts toward Elo'}</small>
                  </span>
                  <Switch label="Ranked" checked={match.ranked} disabled={busy} onChange={actions.toggleRanked} />
                </div>
                <div className="dv-menu-row">
                  <span>Animations</span>
                  <Switch label="Animations" checked={motion} onChange={changeMotion} />
                </div>
                {isDemo && (
                  <button type="button" className="dv-menu-row dv-menu-danger" onClick={thenClose(actions.reset)}>
                    <span>Start over</span>
                  </button>
                )}
                {!isDemo && canManage && (
                  <button type="button" className="dv-menu-row dv-menu-danger" disabled={busy} onClick={thenClose(actions.leave)}>
                    <span>Stop keeping score</span>
                  </button>
                )}
              </div>
            </SubPane>
          )}

          {sub === 'score' && (
            <SubPane title="Fix the score" onClose={() => setSub('more')} motion={motion}>
              <p className="dv-sub-note">Sets the score without adding throws to anyone’s stats.</p>
              <div className="dv-menu-list">
                {[[leftNames, 0], [rightNames, 1]].map(([label, index]) => (
                  <div key={index} className="dv-menu-row">
                    <span>{label}</span>
                    <Stepper
                      label={`${label} score`}
                      value={scoreDraft[index]}
                      onChange={(value) => setScoreDraft((draft) => draft.map((current, side) => (side === index ? value : current)))}
                    />
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="dv-sub-btn dv-sub-ink dv-win-btn"
                disabled={busy}
                onClick={thenClose(() => actions.catchUp(scoreDraft, 'partial'))}
              >
                Set score to {scoreDraft[0]}–{scoreDraft[1]}
              </button>
            </SubPane>
          )}

          {sub === 'roof' && (
            <SubPane title="Off the roof" onClose={closeAllSubs} motion={motion}>
              <div className="dv-roof-tiles">
                {roster.all.map((id) => {
                  const selected = id === editThrowerId;
                  const team = roster.leftPlayers.includes(id) ? roster.leftTeam : roster.rightTeam;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`dv-card dv-roof-card ${selected ? 'dv-card-up' : ''}`}
                      data-team={team}
                      aria-pressed={selected}
                      onClick={() => setEditThrowerId(id)}
                    >
                      <span className="dv-pic">
                        <CardPhoto id={id} name={fullNames[id] || names[id]} url={avatars[id]} />
                      </span>
                      <span className="dv-cap">
                        <b>{names[id]}</b>
                      </span>
                    </button>
                  );
                })}
              </div>
              <RoofConfirmation
                key={editThrowerId}
                disabled={busy}
                target={target}
                team={roster.leftPlayers.includes(editThrowerId) ? leftNames : rightNames}
                onConfirm={thenClose(() => actions.offRoof(editThrowerId))}
              />
            </SubPane>
          )}
        </div>

        {burstKey && (
          <DiceBackBurst
            key={burstKey}
            team={roster.leftPlayers.includes(suggestedId) ? roster.leftTeam : roster.rightTeam}
            teamLabel={roster.leftPlayers.includes(suggestedId) ? leftNames : rightNames}
          />
        )}

        <p className="dv-sr" role="status">{!canManage && !isCompleted ? 'You’re watching' : lastPlayText}</p>
      </main>
    </div>
  );
}
