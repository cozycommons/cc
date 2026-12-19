import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Flag,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Sparkles,
  Undo2,
} from 'lucide-react';
import {
  BottomSheet,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
  SegmentedControl,
} from '../components/Primitives.jsx';

function formatEventText(ev, names) {
  const who = (id) => names?.[id] || 'Player';
  if (ev.kind === 'observation' || ev.kind === 'throw') {
    const thrower = who(ev.thrower_id);
    if (ev.outcome === 'point') return `${thrower} — Point (+1)`;
    if (ev.outcome === 'sink') return `${thrower} — Sink (+1)`;
    if (ev.outcome === 'self_sink') return `${thrower} — Self-sink (+2 opp)`;
    if (ev.outcome === 'miss') return `${thrower} — Miss`;
    if (ev.outcome === 'caught') {
      return ev.catcher_id
        ? `${thrower} — Table hit · caught by ${who(ev.catcher_id)}`
        : `${thrower} — Table hit (dead)`;
    }
    if (ev.outcome === 'invalid') {
      const tags = (ev.characteristics || []).join(' + ');
      return `${thrower} — Invalid${tags ? ` (${tags})` : ''}`;
    }
    if (ev.outcome === 'fifa') {
      const fifa = ev.fifa || {};
      if (fifa.finish === 'goal') {
        return `${thrower} — FIFA goal by ${who(fifa.kicker_id)} (+1)`;
      }
      if (fifa.finish === 'kick_catch') {
        return `${thrower} — FIFA ${who(fifa.kicker_id)} → ${who(fifa.catcher_id)} (+1)`;
      }
      if (fifa.finish === 'goal_saved') {
        return `${thrower} — FIFA ${who(fifa.kicker_id)} saved by ${who(fifa.saver_id)} (0)`;
      }
      return `${thrower} — FIFA`;
    }
    return `${thrower} — ${ev.outcome}`;
  }
  if (ev.kind === 'retoss_decision') {
    return `Retoss called for ${who(ev.thrower_id)}`;
  }
  if (ev.kind === 'score_checkpoint') {
    return `Score adjusted to ${ev.score?.[0]}–${ev.score?.[1]}`;
  }
  if (ev.kind === 'off_roof') {
    return `${who(ev.responsible_player_id || ev.thrower_id)} — Off roof (0–5)`;
  }
  if (ev.kind === 'completion' || ev.kind === 'finish') return 'Game finished';
  if (ev.kind === 'reopen') return 'Game reopened';
  return String(ev.kind || '').replaceAll('_', ' ');
}

function statsForPlayer(recordedPlayers, uid) {
  const raw = recordedPlayers?.[uid] || {};
  const outcomes = raw.outcomes || {};
  const points = outcomes.point ?? raw.points ?? 0;
  const sinks = outcomes.sink ?? raw.sinks ?? 0;
  const selfSinks = outcomes.self_sink ?? raw.self_sinks ?? 0;
  const caught = outcomes.caught ?? 0;
  const misses = outcomes.miss ?? 0;
  const fifa = outcomes.fifa ?? 0;
  const invalid = outcomes.invalid ?? 0;
  const throws = raw.throws ?? (points + sinks + selfSinks + caught + misses + fifa + invalid);
  const catches = raw.table_catches ?? raw.catches ?? 0;
  const fifaGoals = raw.fifa_goals ?? 0;
  const fifaCatches = raw.fifa_catches ?? 0;
  const fifaSaves = raw.fifa_saves ?? 0;
  return { throws, points, sinks, selfSinks, catches, fifaGoals, fifaCatches, fifaSaves };
}

export default function LiveRefereeView({ controller }) {
  const {
    isDemo,
    loading,
    busy,
    error,
    match,
    uiHints,
    pulse,
    canScore,
    isJoined,
    lastToast,
    clearToast,
    actions,
  } = controller;

  const [view, setView] = useState('score');
  const [selectedThrower, setSelectedThrower] = useState('');
  // Inline attribution trays inside the scoring card (zero modal overhead!)
  const [inlineTray, setInlineTray] = useState(null); // null | 'caught' | 'fifa' | 'invalid'
  const [fifaFinish, setFifaFinish] = useState('goal');
  const [fifaKicker, setFifaKicker] = useState('');

  // Rare / detailed bottom sheets
  const [sheet, setSheet] = useState(null); // null | 'more' | 'catchup' | 'offroof' | 'edit'
  const [catchupScore, setCatchupScore] = useState(['0', '0']);
  const [editingEvent, setEditingEvent] = useState(null);
  const [editThrower, setEditThrower] = useState('');
  const [editOutcome, setEditOutcome] = useState('point');
  const [editCatcher, setEditCatcher] = useState('');
  const [editChars, setEditChars] = useState(['short']);
  const [editFifaFinish, setEditFifaFinish] = useState('goal');
  const [editFifaKicker, setEditFifaKicker] = useState('');
  const [editFifaCatcher, setEditFifaCatcher] = useState('');
  const [editFifaSaver, setEditFifaSaver] = useState('');

  const roster = useMemo(() => {
    if (!match) return { leftTeam: '', rightTeam: '', leftPlayers: [], rightPlayers: [], all: [] };
    const [leftTeam, rightTeam] = match.team_order || ['blue', 'clay'];
    const leftPlayers = match.teams?.[leftTeam] || [];
    const rightPlayers = match.teams?.[rightTeam] || [];
    return {
      leftTeam,
      rightTeam,
      leftPlayers,
      rightPlayers,
      all: [...leftPlayers, ...rightPlayers],
    };
  }, [match]);

  useEffect(() => {
    if (uiHints?.suggested_thrower_id) {
      setSelectedThrower(uiHints.suggested_thrower_id);
    } else if (!selectedThrower && roster.all.length > 0) {
      setSelectedThrower(roster.all[0]);
    }
  }, [uiHints?.suggested_thrower_id, roster.all.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!lastToast) return undefined;
    const timer = window.setTimeout(() => clearToast(), 6000);
    return () => window.clearTimeout(timer);
  }, [clearToast, lastToast]);

  if (loading && !match) return <LoadingSkeleton rows={4} />;
  if (!match) {
    return (
      <ErrorBanner
        title="Could not load live game"
        error={error || 'Game not found.'}
        onRetry={actions.reload}
      />
    );
  }

  const names = match.player_names || {};
  const avatars = match.player_avatars || {};
  const leftLabel = roster.leftPlayers.map((id) => names[id] || 'Player').join(' & ');
  const rightLabel = roster.rightPlayers.map((id) => names[id] || 'Player').join(' & ');
  const probLeft = typeof pulse?.team1_probability === 'number'
    ? Math.round(pulse.team1_probability * 100)
    : 50;
  const probRight = 100 - probLeft;
  const targetScore = match.rules_snapshot?.target_score || 5;
  const activeEvents = uiHints?.active_events || match.events || [];
  const retossedSet = new Set(uiHints?.retossed_event_ids || []);
  const pendingRetoss = uiHints?.pending_retoss || null;
  const isCompleted = match.status === 'completed';
  const isReady = match.status === 'ready_to_finish';
  const recordedPlayers = match.projection?.player_stats || match.projection?.recorded_stats?.players || {};

  const throwerOnLeft = roster.leftPlayers.includes(selectedThrower);
  const throwingTeamPlayers = throwerOnLeft ? roster.leftPlayers : roster.rightPlayers;
  const receivingTeamPlayers = throwerOnLeft ? roster.rightPlayers : roster.leftPlayers;

  const submitThrow = async (params) => {
    if (!selectedThrower || busy) return;
    setInlineTray(null);
    setFifaKicker('');
    await actions.recordThrow({
      throwerId: selectedThrower,
      ...(pendingRetoss?.event_id ? { replayOf: pendingRetoss.event_id } : {}),
      ...params,
    });
  };

  const handleToastUndo = async () => {
    if (busy) return;
    if (typeof lastToast?.onUndo === 'function') {
      await lastToast.onUndo();
    } else {
      await actions.undo();
    }
    clearToast();
  };

  const openEditEvent = (ev) => {
    if (!canScore || (ev.kind !== 'observation' && ev.kind !== 'throw')) return;
    const tOnLeft = roster.leftPlayers.includes(ev.thrower_id);
    const recv = tOnLeft ? roster.rightPlayers : roster.leftPlayers;
    const thr = tOnLeft ? roster.leftPlayers : roster.rightPlayers;
    setEditingEvent(ev);
    setEditThrower(ev.thrower_id);
    setEditOutcome(ev.outcome || 'point');
    setEditCatcher(ev.catcher_id || '');
    setEditChars(ev.characteristics?.length ? ev.characteristics : ['short']);
    setEditFifaFinish(ev.fifa?.finish || 'goal');
    setEditFifaKicker(ev.fifa?.kicker_id || recv[0] || '');
    setEditFifaCatcher(ev.fifa?.catcher_id || recv[1] || '');
    setEditFifaSaver(ev.fifa?.saver_id || thr[0] || '');
    setSheet('edit');
  };

  const editThrowerOnLeft = roster.leftPlayers.includes(editThrower);
  const editReceiving = editThrowerOnLeft ? roster.rightPlayers : roster.leftPlayers;
  const editThrowing = editThrowerOnLeft ? roster.leftPlayers : roster.rightPlayers;

  const saveEditEvent = async () => {
    if (!editingEvent || busy) return;
    let fifa = null;
    if (editOutcome === 'fifa') {
      const kickerId = editFifaKicker || editReceiving[0];
      const otherRecv = editReceiving.find((id) => id !== kickerId) || editReceiving[0];
      fifa = {
        finish: editFifaFinish,
        kicker_id: kickerId,
        ...(editFifaFinish === 'kick_catch' ? { catcher_id: editFifaCatcher && editFifaCatcher !== kickerId ? editFifaCatcher : otherRecv } : {}),
        ...(editFifaFinish === 'goal_saved' ? { saver_id: editFifaSaver || editThrowing[0] } : {}),
      };
    }
    await actions.changeThrow({
      targetEventId: editingEvent.id,
      throwerId: editThrower,
      outcome: editOutcome,
      catcherId: editOutcome === 'caught' ? (editCatcher || null) : null,
      characteristics: editOutcome === 'invalid' ? (editChars.length ? editChars : ['short']) : null,
      fifa,
    });
    setSheet(null);
    setEditingEvent(null);
  };

  return (
    <div className="space-y-4">
      {isDemo && (
        <div
          className="rounded-2xl px-4 py-3 flex items-center justify-between gap-3"
          style={{ background: 'var(--dice-gold-soft)', border: '1px solid rgba(200, 146, 42, 0.35)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 shrink-0" style={{ color: '#8A5E0A' }} />
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-wider" style={{ color: '#7D5810' }}>
                Demo / Throwaway Mode
              </p>
              <p className="text-xs" style={{ color: 'var(--dice-ink-secondary)' }}>
                Local only — nothing is saved or broadcast.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={actions.reset}
            className="dice-v2-btn dice-v2-btn-secondary shrink-0"
            style={{ minHeight: 36, padding: '0 10px', fontSize: 12 }}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset
          </button>
        </div>
      )}

      {error && <ErrorBanner error={error} onRetry={actions.reload} />}

      {/* Compact Sticky Scoreboard */}
      <section className="dice-v2-live-sticky" aria-label="Live scoreboard">
        <div className="dice-v2-card px-4 py-3">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="dice-v2-label">
              {isCompleted
                ? 'Final'
                : pendingRetoss
                  ? 'Awaiting retoss'
                  : isReady
                    ? `Ready · to ${targetScore}`
                    : `Live · to ${targetScore}`}
            </span>
            <button
              type="button"
              disabled={busy || (!isDemo && !isJoined)}
              onClick={() => actions.toggleRanked(!match.ranked)}
              aria-label={`Match is ${match.ranked ? 'Ranked' : 'Unranked'}, tap to toggle`}
              className="dice-v2-label px-2.5 py-1 rounded-full cursor-pointer"
              style={{
                background: match.ranked ? 'var(--dice-clay-soft)' : 'var(--dice-surface-muted)',
                color: match.ranked ? 'var(--dice-clay)' : 'var(--dice-ink-secondary)',
                border: '1px solid transparent',
              }}
            >
              {match.ranked ? 'Ranked' : 'Unranked'}
            </button>
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
            <div className="min-w-0 space-y-1">
              <div className="flex -space-x-1.5">
                {roster.leftPlayers.map((uid) => (
                  <PlayerAvatar key={uid} name={names[uid]} url={avatars[uid]} size={26} />
                ))}
              </div>
              <p className="text-xs font-bold leading-tight truncate" style={{ color: 'var(--dice-sky)' }}>
                {leftLabel}
              </p>
            </div>
            <p className="dice-v2-display text-4xl dice-v2-mono px-1.5">
              {match.score?.[0] ?? 0}–{match.score?.[1] ?? 0}
            </p>
            <div className="min-w-0 space-y-1 flex flex-col items-end">
              <div className="flex -space-x-1.5">
                {roster.rightPlayers.map((uid) => (
                  <PlayerAvatar key={uid} name={names[uid]} url={avatars[uid]} size={26} />
                ))}
              </div>
              <p className="text-xs font-bold leading-tight text-right truncate w-full" style={{ color: 'var(--dice-clay)' }}>
                {rightLabel}
              </p>
            </div>
          </div>

          <div className="mt-2.5">
            <div className="flex justify-between text-[11px] dice-v2-mono mb-1" style={{ color: 'var(--dice-ink-muted)' }}>
              <span>{probLeft}% win</span>
              <span>{probRight}% win</span>
            </div>
            <div className="h-1.5 rounded-full overflow-hidden flex" style={{ background: 'var(--dice-surface-muted)' }}>
              <div style={{ width: `${probLeft}%`, background: 'var(--dice-sky)', transition: 'width 0.25s ease' }} />
              <div style={{ width: `${probRight}%`, background: 'var(--dice-clay)', transition: 'width 0.25s ease' }} />
            </div>
          </div>
        </div>

        <div className="mt-2.5">
          <SegmentedControl
            ariaLabel="Live view"
            value={view}
            onChange={setView}
            options={[
              { value: 'score', label: isCompleted ? 'Play log' : 'Referee' },
              { value: 'stats', label: 'Stats' },
            ]}
          />
        </div>
      </section>

      {pendingRetoss && canScore && (
        <div
          role="status"
          className="rounded-2xl px-4 py-3 text-sm font-medium"
          style={{ background: 'var(--dice-sky-soft)', color: 'var(--dice-ink)' }}
        >
          Retoss pending for <strong>{names[pendingRetoss.thrower_id] || 'thrower'}</strong> — the next recorded throw counts as the physical replay.
        </div>
      )}

      {!isDemo && !isJoined && !isCompleted && (
        <div className="dice-v2-card p-4 flex items-center justify-between gap-3">
          <p className="text-sm" style={{ color: 'var(--dice-ink-secondary)' }}>
            Join as a referee to keep score for this game.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={actions.join}
            className="dice-v2-btn dice-v2-btn-primary shrink-0"
          >
            Join referee
          </button>
        </div>
      )}

      {view === 'score' && (
        <div className="space-y-4">
          {canScore && (
            <section className="dice-v2-card p-4 space-y-4" aria-label="Scoring controls">
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="dice-v2-label">Thrower</span>
                  {uiHints?.suggested_thrower_id === selectedThrower && (
                    <span className="text-xs font-medium" style={{ color: 'var(--dice-sky)' }}>
                      {pendingRetoss ? 'Retoss' : 'Up next'}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {roster.all.map((playerId) => {
                    const isLeft = roster.leftPlayers.includes(playerId);
                    const active = selectedThrower === playerId;
                    const accent = isLeft ? 'var(--dice-sky)' : 'var(--dice-clay)';
                    const soft = isLeft ? 'var(--dice-sky-soft)' : 'var(--dice-clay-soft)';
                    return (
                      <button
                        key={playerId}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setSelectedThrower(playerId);
                          setInlineTray(null);
                          setFifaKicker('');
                        }}
                        className="dice-v2-btn justify-start px-2.5"
                        style={{
                          minHeight: 46,
                          background: active ? soft : 'var(--dice-surface)',
                          border: active ? `2px solid ${accent}` : '1px solid var(--dice-border)',
                          color: 'var(--dice-ink)',
                        }}
                      >
                        <PlayerAvatar name={names[playerId]} url={avatars[playerId]} size={26} />
                        <span className="truncate">{names[playerId] || 'Player'}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 1-Tap Scoring Pad + Instant Inline Attribution Trays */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => submitThrow({ outcome: 'point' })}
                  className="dice-v2-btn dice-v2-btn-primary"
                  style={{ minHeight: 54, fontSize: 16 }}
                >
                  Point +1
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => submitThrow({ outcome: 'sink' })}
                  className="dice-v2-btn"
                  style={{
                    minHeight: 54,
                    fontSize: 16,
                    background: 'var(--dice-clay-soft)',
                    color: 'var(--dice-clay)',
                    border: '1px solid rgba(176, 81, 46, 0.35)',
                  }}
                >
                  Sink +1
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-expanded={inlineTray === 'caught'}
                  onClick={() => {
                    if (inlineTray === 'caught') {
                      submitThrow({ outcome: 'caught', catcherId: null });
                    } else {
                      setInlineTray('caught');
                    }
                  }}
                  className="dice-v2-btn dice-v2-btn-secondary"
                  style={{
                    minHeight: 52,
                    fontSize: 15,
                    borderColor: inlineTray === 'caught' ? 'var(--dice-sky)' : undefined,
                    background: inlineTray === 'caught' ? 'var(--dice-sky-soft)' : undefined,
                  }}
                >
                  Table Hit
                </button>
                <button
                  type="button"
                  disabled={busy}
                  aria-expanded={inlineTray === 'fifa'}
                  onClick={() => {
                    setFifaFinish('goal');
                    setFifaKicker('');
                    setInlineTray((curr) => (curr === 'fifa' ? null : 'fifa'));
                  }}
                  className="dice-v2-btn dice-v2-btn-secondary"
                  style={{
                    minHeight: 52,
                    fontSize: 15,
                    borderColor: inlineTray === 'fifa' ? 'var(--dice-sky)' : undefined,
                    background: inlineTray === 'fifa' ? 'var(--dice-sky-soft)' : undefined,
                  }}
                >
                  FIFA
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => submitThrow({ outcome: 'miss' })}
                  className="dice-v2-btn dice-v2-btn-secondary"
                  style={{ minHeight: 48, fontSize: 15 }}
                >
                  Miss
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => submitThrow({ outcome: 'self_sink' })}
                  className="dice-v2-btn dice-v2-btn-secondary"
                  style={{ minHeight: 48, fontSize: 14 }}
                >
                  Self-Sink (+2)
                </button>
              </div>

              {/* Inline Table Hit Attribution Strip (Dead vs Catcher — 1 tap!) */}
              {inlineTray === 'caught' && (
                <div
                  className="rounded-xl p-3 space-y-2"
                  style={{ background: 'var(--dice-bg)', border: '1px solid var(--dice-border)' }}
                  aria-label="Table hit attribution"
                >
                  <div className="flex items-center justify-between">
                    <span className="dice-v2-label">Who caught it?</span>
                    <button
                      type="button"
                      className="text-xs font-semibold"
                      style={{ color: 'var(--dice-ink-muted)' }}
                      onClick={() => setInlineTray(null)}
                    >
                      Cancel
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {receivingTeamPlayers.map((uid) => (
                      <button
                        key={uid}
                        type="button"
                        disabled={busy}
                        onClick={() => submitThrow({ outcome: 'caught', catcherId: uid })}
                        className="dice-v2-btn dice-v2-btn-secondary justify-start px-2.5"
                      >
                        <PlayerAvatar name={names[uid]} url={avatars[uid]} size={24} />
                        <span className="truncate">{names[uid] || 'Defender'}</span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => submitThrow({ outcome: 'caught', catcherId: null })}
                    className="dice-v2-btn dice-v2-btn-ghost w-full"
                    style={{ border: '1px solid var(--dice-border)', minHeight: 40, fontSize: 13 }}
                  >
                    Dead — nobody caught it (0 pts)
                  </button>
                </div>
              )}

              {/* Inline FIFA Attribution Strip (Goal / Kick & Catch / Saved — ALL 3 models!) */}
              {inlineTray === 'fifa' && (
                <div
                  className="rounded-xl p-3 space-y-3"
                  style={{ background: 'var(--dice-bg)', border: '1px solid var(--dice-border)' }}
                  aria-label="FIFA attribution"
                >
                  <div className="flex items-center justify-between">
                    <span className="dice-v2-label">FIFA finish & attribution</span>
                    <button
                      type="button"
                      className="text-xs font-semibold"
                      style={{ color: 'var(--dice-ink-muted)' }}
                      onClick={() => {
                        setInlineTray(null);
                        setFifaKicker('');
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                  <SegmentedControl
                    ariaLabel="FIFA finish"
                    role="radiogroup"
                    value={fifaFinish}
                    onChange={(val) => {
                      setFifaFinish(val);
                      setFifaKicker('');
                    }}
                    options={[
                      { value: 'goal', label: 'Goal (+1)' },
                      { value: 'kick_catch', label: 'Catch (+1)' },
                      { value: 'goal_saved', label: 'Saved (0)' },
                    ]}
                  />

                  {fifaFinish === 'goal' && (
                    <div className="space-y-1.5">
                      <span className="dice-v2-label block">Who kicked the goal?</span>
                      <div className="grid grid-cols-2 gap-2">
                        {receivingTeamPlayers.map((uid) => (
                          <button
                            key={uid}
                            type="button"
                            disabled={busy}
                            onClick={() => submitThrow({
                              outcome: 'fifa',
                              fifa: { finish: 'goal', kicker_id: uid },
                            })}
                            className="dice-v2-btn dice-v2-btn-secondary justify-start px-2.5"
                          >
                            <PlayerAvatar name={names[uid]} url={avatars[uid]} size={24} />
                            <span className="truncate">{names[uid] || 'Kicker'}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {fifaFinish === 'kick_catch' && (
                    <div className="space-y-1.5">
                      <span className="dice-v2-label block">Who caught the kick? (teammate kicked)</span>
                      <div className="grid grid-cols-2 gap-2">
                        {receivingTeamPlayers.map((catcherId) => {
                          const kickerId = receivingTeamPlayers.find((id) => id !== catcherId);
                          return (
                            <button
                              key={catcherId}
                              type="button"
                              disabled={busy || !kickerId}
                              onClick={() => submitThrow({
                                outcome: 'fifa',
                                fifa: { finish: 'kick_catch', kicker_id: kickerId, catcher_id: catcherId },
                              })}
                              className="dice-v2-btn dice-v2-btn-secondary justify-start px-2.5"
                            >
                              <PlayerAvatar name={names[catcherId]} url={avatars[catcherId]} size={24} />
                              <span className="truncate">{names[catcherId] || 'Catcher'}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {fifaFinish === 'goal_saved' && (
                    <div className="space-y-2.5">
                      <div className="space-y-1.5">
                        <span className="dice-v2-label block">1. Who kicked it?</span>
                        <div className="grid grid-cols-2 gap-2">
                          {receivingTeamPlayers.map((uid) => (
                            <button
                              key={uid}
                              type="button"
                              aria-pressed={fifaKicker === uid}
                              onClick={() => setFifaKicker(uid)}
                              className="dice-v2-btn dice-v2-btn-secondary justify-start px-2.5"
                              style={{
                                borderColor: fifaKicker === uid ? 'var(--dice-sky)' : undefined,
                                background: fifaKicker === uid ? 'var(--dice-sky-soft)' : undefined,
                              }}
                            >
                              <PlayerAvatar name={names[uid]} url={avatars[uid]} size={24} />
                              <span className="truncate">{names[uid] || 'Kicker'}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                      {fifaKicker && (
                        <div className="space-y-1.5">
                          <span className="dice-v2-label block">2. Who saved it?</span>
                          <div className="grid grid-cols-2 gap-2">
                            {throwingTeamPlayers.map((saverId) => (
                              <button
                                key={saverId}
                                type="button"
                                disabled={busy}
                                onClick={() => submitThrow({
                                  outcome: 'fifa',
                                  fifa: { finish: 'goal_saved', kicker_id: fifaKicker, saver_id: saverId },
                                })}
                                className="dice-v2-btn dice-v2-btn-primary justify-start px-2.5"
                              >
                                <PlayerAvatar name={names[saverId]} url={avatars[saverId]} size={24} />
                                <span className="truncate">{names[saverId] || 'Saver'}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 1-Tap Invalid (Short / Low / Short + Low) Strip */}
              <div className="grid grid-cols-3 gap-2">
                {[
                  { label: 'Short', chars: ['short'] },
                  { label: 'Low', chars: ['low'] },
                  { label: 'Short + Low', chars: ['short', 'low'] },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    disabled={busy}
                    onClick={() => submitThrow({ outcome: 'invalid', characteristics: opt.chars })}
                    className="dice-v2-btn dice-v2-btn-ghost"
                    style={{
                      minHeight: 38,
                      padding: '0 8px',
                      fontSize: 12,
                      border: '1px solid var(--dice-border)',
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={busy || activeEvents.length === 0}
                  onClick={actions.undo}
                  className="dice-v2-btn dice-v2-btn-ghost"
                  style={{ border: '1px solid var(--dice-border)' }}
                >
                  <Undo2 className="w-4 h-4" />
                  Undo
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setSheet('more')}
                  className="dice-v2-btn dice-v2-btn-ghost"
                  style={{ border: '1px solid var(--dice-border)' }}
                >
                  <MoreHorizontal className="w-4 h-4" />
                  More actions
                </button>
              </div>

              {isReady && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={actions.finish}
                  className="dice-v2-btn w-full"
                  style={{ background: 'var(--dice-green)', color: '#fff', minHeight: 50, fontSize: 15 }}
                >
                  <CheckCircle2 className="w-5 h-5" />
                  Finish Game ({match.score[0]}–{match.score[1]})
                </button>
              )}
            </section>
          )}

          {isCompleted && (isDemo || isJoined) && (
            <div className="dice-v2-card p-4 flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-bold">Game complete</p>
                <p className="text-xs" style={{ color: 'var(--dice-ink-secondary)' }}>
                  Tap Reopen anytime to undo or fix a call.
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={actions.reopen}
                className="dice-v2-btn dice-v2-btn-secondary shrink-0"
              >
                Reopen
              </button>
            </div>
          )}

          {/* Compact Attributed Play Log (tap any play to edit attribution or retoss) */}
          <section className="dice-v2-card p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="dice-v2-label">Play Log ({activeEvents.length})</h3>
              {canScore && activeEvents.length > 0 && (
                <span className="text-[11px]" style={{ color: 'var(--dice-ink-muted)' }}>
                  Tap play to fix / retoss
                </span>
              )}
            </div>
            {activeEvents.length === 0 ? (
              <p className="text-sm py-3 text-center" style={{ color: 'var(--dice-ink-secondary)' }}>
                Tap any outcome above — every action has 1-tap Undo.
              </p>
            ) : (
              <ol className="divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                {[...activeEvents].reverse().slice(0, 25).map((ev) => {
                  const isObs = ev.kind === 'observation' || ev.kind === 'throw';
                  const isRetossed = retossedSet.has(ev.id);
                  return (
                    <li key={ev.id} className="py-1.5">
                      <button
                        type="button"
                        disabled={!canScore || !isObs}
                        onClick={() => openEditEvent(ev)}
                        className="w-full py-1.5 flex items-center justify-between gap-2 text-left text-sm rounded-lg"
                        style={{ opacity: isRetossed ? 0.5 : 1 }}
                      >
                        <span className="min-w-0 truncate">
                          <span style={{ textDecoration: isRetossed ? 'line-through' : 'none' }}>
                            {formatEventText(ev, names)}
                          </span>
                          {isRetossed && (
                            <span className="ml-1.5 text-xs font-semibold" style={{ color: 'var(--dice-ink-muted)' }}>
                              (retossed)
                            </span>
                          )}
                        </span>
                        <span className="inline-flex items-center gap-1.5 shrink-0 dice-v2-mono text-xs" style={{ color: 'var(--dice-ink-muted)' }}>
                          #{ev.sequence}
                          {canScore && isObs && <Pencil className="w-3 h-3" />}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>
      )}

      {view === 'stats' && (
        <section className="dice-v2-card p-4 space-y-3">
          <h3 className="dice-v2-label">Attributed Player Stats</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left" style={{ color: 'var(--dice-ink-muted)', fontSize: 11 }}>
                  <th className="py-2 pr-2 font-semibold">Player</th>
                  <th className="py-2 px-1 text-right font-semibold">Thr</th>
                  <th className="py-2 px-1 text-right font-semibold">Pts</th>
                  <th className="py-2 px-1 text-right font-semibold">Snk</th>
                  <th className="py-2 px-1 text-right font-semibold">Cat</th>
                  <th className="py-2 pl-1 text-right font-semibold">FIFA G/C/S</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--dice-border)' }}>
                {roster.all.map((uid) => {
                  const s = statsForPlayer(recordedPlayers, uid);
                  return (
                    <tr key={uid}>
                      <td className="py-2.5 pr-2 font-semibold">
                        <span className="inline-flex items-center gap-2">
                          <PlayerAvatar name={names[uid]} url={avatars[uid]} size={24} />
                          <span>{names[uid] || 'Player'}</span>
                        </span>
                      </td>
                      <td className="py-2.5 px-1 text-right dice-v2-mono">{s.throws}</td>
                      <td className="py-2.5 px-1 text-right dice-v2-mono">{s.points}</td>
                      <td className="py-2.5 px-1 text-right dice-v2-mono">{s.sinks}</td>
                      <td className="py-2.5 px-1 text-right dice-v2-mono">{s.catches}</td>
                      <td className="py-2.5 pl-1 text-right dice-v2-mono">
                        {s.fifaGoals}/{s.fifaCatches}/{s.fifaSaves}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Edit Play / Attribution / Retoss Sheet */}
      <BottomSheet
        open={sheet === 'edit' && Boolean(editingEvent)}
        onClose={() => setSheet(null)}
        title="Fix play & attribution"
        subtitle={editingEvent ? `Play #${editingEvent.sequence}` : ''}
      >
        {editingEvent && (
          <div className="space-y-4">
            <label className="block space-y-1">
              <span className="dice-v2-label">Thrower</span>
              <select
                className="dice-v2-input"
                value={editThrower}
                onChange={(e) => {
                  setEditThrower(e.target.value);
                  setEditCatcher('');
                }}
              >
                {roster.all.map((uid) => (
                  <option key={uid} value={uid}>{names[uid] || 'Player'}</option>
                ))}
              </select>
            </label>

            <label className="block space-y-1">
              <span className="dice-v2-label">Outcome</span>
              <select
                className="dice-v2-input"
                value={editOutcome}
                onChange={(e) => setEditOutcome(e.target.value)}
              >
                <option value="point">Point (+1)</option>
                <option value="sink">Sink (+1)</option>
                <option value="caught">Table hit (0)</option>
                <option value="fifa">FIFA</option>
                <option value="miss">Miss (0)</option>
                <option value="self_sink">Self-sink (+2 opp)</option>
                <option value="invalid">Invalid (short / low)</option>
              </select>
            </label>

            {editOutcome === 'caught' && (
              <label className="block space-y-1">
                <span className="dice-v2-label">Catcher (receiving team)</span>
                <select
                  className="dice-v2-input"
                  value={editCatcher}
                  onChange={(e) => setEditCatcher(e.target.value)}
                >
                  <option value="">Dead — nobody caught it</option>
                  {editReceiving.map((uid) => (
                    <option key={uid} value={uid}>{names[uid] || 'Player'}</option>
                  ))}
                </select>
              </label>
            )}

            {editOutcome === 'invalid' && (
              <div className="space-y-1.5">
                <span className="dice-v2-label block">Reason</span>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { label: 'Short', chars: ['short'] },
                    { label: 'Low', chars: ['low'] },
                    { label: 'Both', chars: ['short', 'low'] },
                  ].map((opt) => {
                    const active = opt.chars.join(',') === editChars.join(',');
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => setEditChars(opt.chars)}
                        className={`dice-v2-btn ${active ? 'dice-v2-btn-primary' : 'dice-v2-btn-secondary'}`}
                        style={{ minHeight: 40, fontSize: 13 }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {editOutcome === 'fifa' && (
              <div className="space-y-3">
                <SegmentedControl
                  ariaLabel="Edit FIFA finish"
                  role="radiogroup"
                  value={editFifaFinish}
                  onChange={setEditFifaFinish}
                  options={[
                    { value: 'goal', label: 'Goal (+1)' },
                    { value: 'kick_catch', label: 'Catch (+1)' },
                    { value: 'goal_saved', label: 'Saved (0)' },
                  ]}
                />
                <label className="block space-y-1">
                  <span className="dice-v2-label">Kicker (receiving team)</span>
                  <select
                    className="dice-v2-input"
                    value={editFifaKicker}
                    onChange={(e) => setEditFifaKicker(e.target.value)}
                  >
                    {editReceiving.map((uid) => (
                      <option key={uid} value={uid}>{names[uid] || 'Player'}</option>
                    ))}
                  </select>
                </label>
                {editFifaFinish === 'kick_catch' && (
                  <label className="block space-y-1">
                    <span className="dice-v2-label">Catcher (teammate)</span>
                    <select
                      className="dice-v2-input"
                      value={editFifaCatcher}
                      onChange={(e) => setEditFifaCatcher(e.target.value)}
                    >
                      {editReceiving.filter((id) => id !== editFifaKicker).map((uid) => (
                        <option key={uid} value={uid}>{names[uid] || 'Player'}</option>
                      ))}
                    </select>
                  </label>
                )}
                {editFifaFinish === 'goal_saved' && (
                  <label className="block space-y-1">
                    <span className="dice-v2-label">Saver (throwing team)</span>
                    <select
                      className="dice-v2-input"
                      value={editFifaSaver}
                      onChange={(e) => setEditFifaSaver(e.target.value)}
                    >
                      {editThrowing.map((uid) => (
                        <option key={uid} value={uid}>{names[uid] || 'Player'}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={saveEditEvent}
              className="dice-v2-btn dice-v2-btn-primary w-full"
            >
              Save attribution
            </button>

            <div className="grid grid-cols-2 gap-2.5 pt-2" style={{ borderTop: '1px solid var(--dice-border)' }}>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  await actions.retoss({ targetEventId: editingEvent.id, throwerId: editingEvent.thrower_id });
                  setSheet(null);
                  setEditingEvent(null);
                }}
                className="dice-v2-btn dice-v2-btn-secondary w-full"
              >
                Retoss
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  await actions.removeMistake(editingEvent.id);
                  setSheet(null);
                  setEditingEvent(null);
                }}
                className="dice-v2-btn dice-v2-btn-ghost w-full"
                style={{ color: 'var(--dice-danger)', border: '1px solid var(--dice-border)' }}
              >
                Remove
              </button>
            </div>
          </div>
        )}
      </BottomSheet>

      {/* More Actions Sheet */}
      <BottomSheet
        open={sheet === 'more'}
        onClose={() => setSheet(null)}
        title="More actions"
        subtitle="Game-level adjustments"
      >
        <div className="space-y-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setCatchupScore([String(match.score?.[0] ?? 0), String(match.score?.[1] ?? 0)]);
              setSheet('catchup');
            }}
            className="dice-v2-btn dice-v2-btn-secondary w-full"
          >
            Fix score (catch-up checkpoint)
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setSheet('offroof')}
            className="dice-v2-btn dice-v2-btn-secondary w-full"
            style={{ color: 'var(--dice-danger)' }}
          >
            <Flag className="w-4 h-4" />
            Off the roof (0–5 loss)
          </button>
          {!isDemo && isJoined && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                await actions.leave();
                setSheet(null);
              }}
              className="dice-v2-btn dice-v2-btn-ghost w-full"
            >
              Leave referee role
            </button>
          )}
        </div>
      </BottomSheet>

      {/* Score Catch-Up Sheet */}
      <BottomSheet
        open={sheet === 'catchup'}
        onClose={() => setSheet(null)}
        title="Fix official score"
        subtitle="Set the known score without inventing missing throws"
      >
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const left = Math.max(0, parseInt(catchupScore[0], 10) || 0);
            const right = Math.max(0, parseInt(catchupScore[1], 10) || 0);
            await actions.catchUp([left, right], 'partial');
            setSheet(null);
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="dice-v2-label block truncate">{leftLabel}</span>
              <input
                type="number"
                inputMode="numeric"
                min="0"
                className="dice-v2-input dice-v2-mono text-center text-xl font-bold"
                value={catchupScore[0]}
                onChange={(e) => setCatchupScore([e.target.value, catchupScore[1]])}
              />
            </label>
            <label className="space-y-1">
              <span className="dice-v2-label block truncate">{rightLabel}</span>
              <input
                type="number"
                inputMode="numeric"
                min="0"
                className="dice-v2-input dice-v2-mono text-center text-xl font-bold"
                value={catchupScore[1]}
                onChange={(e) => setCatchupScore([catchupScore[0], e.target.value])}
              />
            </label>
          </div>
          <button type="submit" disabled={busy} className="dice-v2-btn dice-v2-btn-primary w-full">
            Update score
          </button>
        </form>
      </BottomSheet>

      {/* Off-roof Sheet */}
      <BottomSheet
        open={sheet === 'offroof'}
        onClose={() => setSheet(null)}
        title="Off the roof"
        subtitle="Pick who caused it — immediate 0–5 loss for their team"
      >
        <div className="space-y-2.5">
          {roster.all.map((uid) => (
            <button
              key={uid}
              type="button"
              disabled={busy}
              onClick={async () => {
                await actions.offRoof(uid);
                setSheet(null);
              }}
              className="dice-v2-btn dice-v2-btn-secondary w-full justify-between"
            >
              <span className="flex items-center gap-2.5">
                <PlayerAvatar name={names[uid]} url={avatars[uid]} size={28} />
                <span>{names[uid] || 'Player'}</span>
              </span>
              <span className="text-xs font-semibold" style={{ color: 'var(--dice-danger)' }}>
                0–5 loss
              </span>
            </button>
          ))}
        </div>
      </BottomSheet>

      {/* Universal 1-Tap Undo Toast */}
      {lastToast && !sheet && (
        <div className="dice-v2-toast-shell" role="status" aria-live="polite">
          <div className="dice-v2-toast">
            <span className="text-sm font-medium truncate">{lastToast.summary}</span>
            <button
              type="button"
              disabled={busy}
              onClick={handleToastUndo}
              className="text-xs font-bold uppercase tracking-wider px-3 py-1.5 rounded-lg shrink-0"
              style={{ background: 'rgba(255, 253, 248, 0.18)', color: '#FFFDF8' }}
            >
              Undo
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
