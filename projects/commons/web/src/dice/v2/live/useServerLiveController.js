import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { diceV2Api } from '../client.js';
import { describePlay, newRequestKey, shortNames } from '../format.js';

const POLL_MS = 2500;
const STALE_TAP = 'The score changed before your tap landed. Check it, then tap again.';

export function useServerLiveController({ matchId, auth }) {
  const [match, setMatch] = useState(null);
  const [pulse, setPulse] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [lastToast, setLastToast] = useState(null);
  const loadingRef = useRef(false);
  const latestLoadRef = useRef(0);
  const versionRef = useRef(null);

  const load = useCallback(async () => {
    if (!auth?.token || !matchId) return;
    latestLoadRef.current += 1;
    const thisLoad = latestLoadRef.current;
    const isLatest = () => thisLoad === latestLoadRef.current;
    loadingRef.current = true;
    try {
      const [detail, pulseRes] = await Promise.all([
        diceV2Api.getLiveGame(auth.token, matchId),
        diceV2Api.getLivePulse(auth.token, matchId).catch(() => null),
      ]);
      if (!isLatest()) return;
      versionRef.current = detail.version;
      setMatch(detail);
      setPulse(pulseRes?.match_version === detail.version ? pulseRes : null);
      setLoadError(null);
    } catch (err) {
      if (isLatest()) setLoadError(err);
    } finally {
      if (isLatest()) {
        setLoading(false);
        loadingRef.current = false;
      }
    }
  }, [auth?.token, matchId]);

  const poll = useCallback(() => {
    if (document.visibilityState !== 'hidden' && !loadingRef.current) load();
  }, [load]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!auth?.token || !matchId || match?.status === 'completed') return undefined;
    const interval = window.setInterval(poll, POLL_MS);
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [auth?.token, match?.status, matchId, poll]);

  const isJoined = useMemo(() => {
    if (!match || !auth?.user?.id) return false;
    return (match.referees || []).some((r) => r.user_id === auth.user.id && !r.left_at);
  }, [auth?.user?.id, match]);

  const sendCommand = useCallback(async (body, summary, onUndo = null) => {
    if (!auth?.token || versionRef.current === null) return;
    setBusy(true);
    setActionError(null);
    try {
      const payload = {
        ...body,
        client_command_id: newRequestKey(),
        expected_version: versionRef.current,
      };
      const receipt = await diceV2Api.sendLiveCommand(auth.token, matchId, payload);
      if (summary) {
        setLastToast({ id: receipt?.last_sequence || Date.now(), summary, onUndo });
      }
      await load();
      return receipt;
    } catch (err) {
      const isStale = err?.code === 'dice_live.stale_version';
      setActionError(isStale ? STALE_TAP : err);
      if (err?.status === 409) await load();
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, matchId]);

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
      describePlay({ ...command, kind: 'observation' }, shortNames(match?.player_names || {})),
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
      `Updated: ${describePlay({ ...command, kind: 'observation' }, shortNames(match?.player_names || {}))}`,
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
    return sendCommand(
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

  const reopen = useCallback(async () => {
    await sendCommand({ kind: 'reopen', reason: 'mistaken_entry' }, 'Game reopened');
  }, [sendCommand]);

  const offRoof = useCallback(async (responsiblePlayerId) => {
    const name = match?.player_names?.[responsiblePlayerId] || 'Player';
    await sendCommand(
      { kind: 'off_roof', responsible_player_id: responsiblePlayerId },
      `${name} threw it off the roof`,
      reopen,
    );
  }, [match?.player_names, reopen, sendCommand]);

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
      await load();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, matchId]);

  const leave = useCallback(async () => {
    if (!auth?.token || !matchId) return;
    setBusy(true);
    try {
      await diceV2Api.leaveLiveGame(auth.token, matchId);
      await load();
    } catch (err) {
      setActionError(err);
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
      await load();
      setLastToast({
        id: `ranked-${Date.now()}`,
        summary: next ? 'Now ranked' : 'Now unranked',
        onUndo: () => toggleRanked(!next),
      });
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }, [auth?.token, load, matchId]);

  return {
    isDemo: false,
    loading,
    busy,
    error: actionError || loadError,
    match,
    uiHints: match?.ui_hints || null,
    leftChance: pulse?.points?.at(-1)?.team1_win_probability ?? null,
    testOdds: pulse?.throw_odds?.team1_win_probability ?? null,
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
      extendGame: (target) => sendCommand({ kind: 'extend_game', extended_target: target }, `Play to ${target}`),
      offRoof,
      finish,
      reopen,
      toggleRanked,
      join,
      leave,
      reload: () => {
        setActionError(null);
        load();
      },
    },
  };
}
