import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { diceV2Api } from '../client.js';

function newCommandId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function summarizeThrow(names, { throwerId, outcome, catcherId, characteristics, fifa }) {
  const who = (id) => names?.[id] || 'Player';
  const name = who(throwerId);
  if (outcome === 'point') return `${name} scored (+1)`;
  if (outcome === 'sink') return `${name} sunk it (+1)`;
  if (outcome === 'self_sink') return `${name} self-sunk (+2 opp)`;
  if (outcome === 'miss') return `${name} missed`;
  if (outcome === 'caught') {
    return catcherId ? `${name} hit table · caught by ${who(catcherId)}` : `${name} hit table (dead)`;
  }
  if (outcome === 'invalid') {
    return `${name} invalid (${(characteristics || []).join(' + ') || 'short'})`;
  }
  if (outcome === 'fifa' && fifa) {
    if (fifa.finish === 'goal') return `FIFA goal by ${who(fifa.kicker_id)} (+1)`;
    if (fifa.finish === 'kick_catch') return `FIFA ${who(fifa.kicker_id)} → ${who(fifa.catcher_id)} (+1)`;
    if (fifa.finish === 'goal_saved') return `FIFA saved by ${who(fifa.saver_id)} (0)`;
  }
  return `${name}: ${outcome}`;
}

export function useServerLiveController({ matchId, auth }) {
  const [match, setMatch] = useState(null);
  const [pulse, setPulse] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [lastToast, setLastToast] = useState(null);
  const inFlightRef = useRef(false);

  const load = useCallback(async ({ silent = false } = {}) => {
    if (!auth?.token || !matchId) return;
    if (inFlightRef.current && silent) return;
    inFlightRef.current = true;
    if (!silent) setLoading((prev) => prev || !match);
    try {
      const [detail, pulseRes] = await Promise.all([
        diceV2Api.getLiveGame(auth.token, matchId),
        diceV2Api.getLivePulse(auth.token, matchId).catch(() => null),
      ]);
      setMatch(detail);
      if (pulseRes) setPulse(pulseRes);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
      inFlightRef.current = false;
    }
  }, [auth?.token, match, matchId]);

  useEffect(() => {
    load();
  }, [matchId, auth?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!auth?.token || !matchId || match?.status === 'completed') return undefined;
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        load({ silent: true });
      }
    }, 2500);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load({ silent: true });
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth?.token, load, match?.status, matchId]);

  const isJoined = useMemo(() => {
    if (!match || !auth?.user?.id) return false;
    return (match.referees || []).some((r) => r.user_id === auth.user.id && !r.left_at);
  }, [auth?.user?.id, match]);

  const sendCommand = useCallback(async (body, summary, onUndo = null) => {
    if (!auth?.token || !match) return;
    setBusy(true);
    setError(null);
    try {
      const payload = {
        ...body,
        client_command_id: newCommandId(),
        expected_version: match.version,
      };
      const receipt = await diceV2Api.sendLiveCommand(auth.token, match.id, payload);
      if (summary) {
        setLastToast({ id: receipt?.last_sequence || Date.now(), summary, onUndo });
      }
      await load({ silent: true });
    } catch (err) {
      setError(err);
      if (err?.status === 409) {
        await load({ silent: true });
      }
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, match]);

  // Strict server LiveCommand contract (`projects/commons/backend/dice/live_service.py`)
  const recordThrow = useCallback(async ({
    throwerId,
    outcome,
    catcherId = null,
    characteristics = null,
    fifa = null,
    replayOf = null,
  }) => {
    const command = {
      kind: 'record_throw',
      thrower_id: throwerId,
      outcome,
      ...(outcome === 'caught' && catcherId ? { catcher_id: catcherId } : {}),
      ...(outcome === 'invalid' && characteristics?.length ? { characteristics } : {}),
      ...(outcome === 'fifa' && fifa ? { fifa } : {}),
      ...(replayOf ? { replay_of: replayOf } : {}),
    };
    await sendCommand(
      command,
      summarizeThrow(match?.player_names, { throwerId, outcome, catcherId, characteristics, fifa }),
    );
  }, [match?.player_names, sendCommand]);

  const changeThrow = useCallback(async ({
    targetEventId,
    throwerId,
    outcome,
    catcherId = null,
    characteristics = null,
    fifa = null,
  }) => {
    const command = {
      kind: 'change_throw',
      target_event_id: targetEventId,
      thrower_id: throwerId,
      outcome,
      ...(outcome === 'caught' && catcherId ? { catcher_id: catcherId } : {}),
      ...(outcome === 'invalid' && characteristics?.length ? { characteristics } : {}),
      ...(outcome === 'fifa' && fifa ? { fifa } : {}),
      reason: 'mistaken_entry',
    };
    await sendCommand(
      command,
      `Updated: ${summarizeThrow(match?.player_names, { throwerId, outcome, catcherId, characteristics, fifa })}`,
    );
  }, [match?.player_names, sendCommand]);

  const removeMistake = useCallback(async (targetEventId) => {
    await sendCommand(
      { kind: 'remove_mistake', target_event_id: targetEventId, reason: 'mistaken_entry' },
      'Entry removed',
    );
  }, [sendCommand]);

  const retoss = useCallback(async ({ targetEventId, throwerId }) => {
    const name = match?.player_names?.[throwerId] || 'Player';
    await sendCommand(
      {
        kind: 'retoss',
        target_event_id: targetEventId,
        thrower_id: throwerId,
        decision_basis: 'teams_agreed',
        disputed_calls: [],
      },
      `Retoss called for ${name}`,
    );
  }, [match?.player_names, sendCommand]);

  const undo = useCallback(async () => {
    const targetId = match?.ui_hints?.latest_active_event_id;
    await sendCommand(
      {
        kind: 'undo_last',
        ...(targetId ? { target_event_id: targetId } : {}),
        reason: 'mistaken_entry',
      },
      'Last entry undone',
    );
  }, [match?.ui_hints?.latest_active_event_id, sendCommand]);

  const catchUp = useCallback(async (score, coverage = 'partial') => {
    await sendCommand(
      { kind: 'fix_score', score, coverage },
      `Score set to ${score[0]}–${score[1]}`,
    );
  }, [sendCommand]);

  const offRoof = useCallback(async (responsiblePlayerId) => {
    const name = match?.player_names?.[responsiblePlayerId] || 'Player';
    await sendCommand(
      { kind: 'off_roof', responsible_player_id: responsiblePlayerId },
      `${name} off the roof (0–5)`,
    );
  }, [match?.player_names, sendCommand]);

  const reopen = useCallback(async () => {
    await sendCommand({ kind: 'reopen', reason: 'mistaken_entry' }, 'Game reopened');
  }, [sendCommand]);

  const finish = useCallback(async () => {
    const coverage = match?.detail_coverage || 'complete';
    const terminationReason = match?.status === 'ready_to_finish' ? 'target_reached' : 'other';
    await sendCommand(
      { kind: 'finish', coverage, termination_reason: terminationReason },
      'Game finished',
      reopen,
    );
  }, [match?.detail_coverage, match?.status, reopen, sendCommand]);

  const join = useCallback(async () => {
    if (!auth?.token || !matchId) return;
    setBusy(true);
    try {
      await diceV2Api.joinLiveGame(auth.token, matchId);
      await load({ silent: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, matchId]);

  const leave = useCallback(async () => {
    if (!auth?.token || !matchId) return;
    setBusy(true);
    try {
      await diceV2Api.leaveLiveGame(auth.token, matchId);
      await load({ silent: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, matchId]);

  const toggleRanked = useCallback(async (nextRanked) => {
    if (!auth?.token || !matchId) return;
    const next = Boolean(nextRanked);
    setBusy(true);
    try {
      await diceV2Api.updateLiveSettings(auth.token, matchId, { ranked: next });
      await load({ silent: true });
      setLastToast({
        id: `ranked-${Date.now()}`,
        summary: next ? 'Switched to Ranked' : 'Switched to Unranked',
        onUndo: () => toggleRanked(!next),
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, matchId]);

  return {
    isDemo: false,
    loading,
    busy,
    error,
    match,
    uiHints: match?.ui_hints || null,
    pulse,
    canScore: isJoined && match?.status !== 'completed',
    isJoined,
    lastToast,
    clearToast: () => setLastToast(null),
    actions: {
      recordThrow,
      changeThrow,
      removeMistake,
      retoss,
      undo,
      catchUp,
      offRoof,
      finish,
      reopen,
      toggleRanked,
      join,
      leave,
      reload: () => load({ silent: false }),
    },
  };
}
