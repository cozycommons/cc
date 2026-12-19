import { useCallback, useMemo, useState } from 'react';

const DEMO_ROSTER = {
  team_order: ['blue', 'clay'],
  teams: {
    blue: ['demo-alex', 'demo-sam'],
    clay: ['demo-jordan', 'demo-riley'],
  },
  player_names: {
    'demo-alex': 'Alex',
    'demo-sam': 'Sam',
    'demo-jordan': 'Jordan',
    'demo-riley': 'Riley',
  },
  player_avatars: {},
};

function teamForPlayer(teams, playerId) {
  for (const [teamId, members] of Object.entries(teams)) {
    if (members.includes(playerId)) return teamId;
  }
  return null;
}

function estimateWinProb(score, target) {
  const [a, b] = score;
  if (a >= target && a > b) return 0.99;
  if (b >= target && b > a) return 0.01;
  const diff = a - b;
  const progress = Math.min(1, (a + b) / Math.max(1, target * 1.8));
  const weight = 0.55 + progress * 0.65;
  const p = 1 / (1 + Math.exp(-diff * weight));
  return Math.max(0.03, Math.min(0.97, p));
}

function emptyPlayerStats() {
  return {
    outcomes: { miss: 0, caught: 0, point: 0, sink: 0, self_sink: 0, fifa: 0, invalid: 0 },
    table_catches: 0,
    fifa_goals: 0,
    fifa_kicks: 0,
    fifa_catches: 0,
    fifa_saves: 0,
  };
}

function summarizeThrow(names, { throwerId, outcome, catcherId, characteristics, fifa }) {
  const who = (id) => names[id] || 'Player';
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

function projectDemoEvents(events, targetScore = 5) {
  let score = [0, 0];
  let status = 'active';
  const playerStats = {};
  for (const uid of [...DEMO_ROSTER.teams.blue, ...DEMO_ROSTER.teams.clay]) {
    playerStats[uid] = emptyPlayerStats();
  }

  const retossedIds = new Set(
    events
      .filter((e) => e.kind === 'retoss_decision' && e.target_event_id)
      .map((e) => e.target_event_id),
  );
  const replayedDecisionIds = new Set(
    events.filter((e) => e.replay_of).map((e) => e.replay_of),
  );

  let pendingRetoss = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.kind === 'retoss_decision' && !replayedDecisionIds.has(ev.id)) {
      pendingRetoss = {
        event_id: ev.id,
        sequence: ev.sequence,
        target_event_id: ev.target_event_id,
        thrower_id: ev.thrower_id,
        team_id: teamForPlayer(DEMO_ROSTER.teams, ev.thrower_id),
      };
      break;
    }
  }

  const history = [];
  for (const event of events) {
    if (event.kind === 'observation') {
      if (retossedIds.has(event.id)) {
        continue;
      }
      const throwerStats = playerStats[event.thrower_id];
      const teamIdx = teamForPlayer(DEMO_ROSTER.teams, event.thrower_id) === 'blue' ? 0 : 1;
      const oppIdx = teamIdx === 0 ? 1 : 0;

      if (throwerStats && event.outcome in throwerStats.outcomes) {
        throwerStats.outcomes[event.outcome] += 1;
      }

      if (event.outcome === 'point' || event.outcome === 'sink') {
        score = teamIdx === 0 ? [score[0] + 1, score[1]] : [score[0], score[1] + 1];
      } else if (event.outcome === 'self_sink') {
        // Strict Dice rule: self-sink awards +2 to opposing team, blamed on thrower.
        score = oppIdx === 0 ? [score[0] + 2, score[1]] : [score[0], score[1] + 2];
      } else if (event.outcome === 'caught') {
        if (event.catcher_id && playerStats[event.catcher_id]) {
          playerStats[event.catcher_id].table_catches += 1;
        }
      } else if (event.outcome === 'fifa' && event.fifa) {
        const { finish, kicker_id: kickerId, catcher_id: catcherId, saver_id: saverId } = event.fifa;
        if (kickerId && playerStats[kickerId]) playerStats[kickerId].fifa_kicks += 1;
        if (finish === 'goal') {
          score = oppIdx === 0 ? [score[0] + 1, score[1]] : [score[0], score[1] + 1];
          if (kickerId && playerStats[kickerId]) playerStats[kickerId].fifa_goals += 1;
        } else if (finish === 'kick_catch') {
          score = oppIdx === 0 ? [score[0] + 1, score[1]] : [score[0], score[1] + 1];
          if (catcherId && playerStats[catcherId]) playerStats[catcherId].fifa_catches += 1;
        } else if (finish === 'goal_saved') {
          if (saverId && playerStats[saverId]) playerStats[saverId].fifa_saves += 1;
        }
      }

      status = Math.max(score[0], score[1]) >= targetScore && score[0] !== score[1]
        ? 'ready_to_finish'
        : 'active';
    } else if (event.kind === 'score_checkpoint') {
      score = [...event.score];
      status = Math.max(score[0], score[1]) >= targetScore && score[0] !== score[1]
        ? 'ready_to_finish'
        : 'active';
    } else if (event.kind === 'off_roof') {
      const losingIdx = teamForPlayer(DEMO_ROSTER.teams, event.responsible_player_id) === 'blue' ? 0 : 1;
      score = losingIdx === 0 ? [0, targetScore] : [targetScore, 0];
      status = 'completed';
    } else if (event.kind === 'completion') {
      status = 'completed';
    } else if (event.kind === 'reopen') {
      status = Math.max(score[0], score[1]) >= targetScore && score[0] !== score[1]
        ? 'ready_to_finish'
        : 'active';
    }

    history.push({
      sequence: event.sequence,
      score: [...score],
      team1_probability: estimateWinProb(score, targetScore),
    });
  }

  if (pendingRetoss && status !== 'completed') {
    status = 'awaiting_replay';
  }

  // Advisory turn suggestion
  let suggestedThrowerId = DEMO_ROSTER.teams.blue[0];
  if (pendingRetoss?.thrower_id) {
    suggestedThrowerId = pendingRetoss.thrower_id;
  } else {
    const throwsSinceCheckpoint = [];
    for (const ev of events) {
      if (ev.kind === 'score_checkpoint') throwsSinceCheckpoint.length = 0;
      else if (ev.kind === 'observation' && !retossedIds.has(ev.id)) throwsSinceCheckpoint.push(ev);
    }
    if (throwsSinceCheckpoint.length > 0) {
      const last = throwsSinceCheckpoint[throwsSinceCheckpoint.length - 1];
      const lastTeam = teamForPlayer(DEMO_ROSTER.teams, last.thrower_id);
      let consecutive = 0;
      for (let i = throwsSinceCheckpoint.length - 1; i >= 0; i -= 1) {
        if (teamForPlayer(DEMO_ROSTER.teams, throwsSinceCheckpoint[i].thrower_id) === lastTeam) {
          consecutive += 1;
        } else {
          break;
        }
      }
      const otherTeam = lastTeam === 'blue' ? 'clay' : 'blue';
      const nextTeam = consecutive < 2 ? lastTeam : otherTeam;
      const members = DEMO_ROSTER.teams[nextTeam];
      const lastOnNext = [...throwsSinceCheckpoint]
        .reverse()
        .find((ev) => teamForPlayer(DEMO_ROSTER.teams, ev.thrower_id) === nextTeam);
      if (lastOnNext && members.includes(lastOnNext.thrower_id)) {
        suggestedThrowerId = members[(members.indexOf(lastOnNext.thrower_id) + 1) % members.length];
      } else {
        suggestedThrowerId = members[0];
      }
    }
  }

  return {
    score,
    status,
    playerStats,
    probability: estimateWinProb(score, targetScore),
    history,
    suggestedThrowerId,
    pendingRetoss,
    retossedIds: [...retossedIds],
  };
}

export function useDemoLiveController({ targetScore = 5 } = {}) {
  const [events, setEvents] = useState([]);
  const [ranked, setRanked] = useState(false);
  const [lastToast, setLastToast] = useState(null);

  const projected = useMemo(
    () => projectDemoEvents(events, targetScore),
    [events, targetScore],
  );

  const match = useMemo(() => ({
    id: 'demo-throwaway',
    created_at: new Date().toISOString(),
    team_order: DEMO_ROSTER.team_order,
    teams: DEMO_ROSTER.teams,
    player_names: DEMO_ROSTER.player_names,
    player_avatars: DEMO_ROSTER.player_avatars,
    rules_snapshot: { target_score: targetScore, win_by: 1 },
    version: events.length,
    status: projected.status,
    detail_coverage: 'complete',
    ranked,
    score: projected.score,
    referees: [{ user_id: 'demo-ref', left_at: null }],
    events,
    projection: {
      score: projected.score,
      status: projected.status,
      player_stats: projected.playerStats,
    },
  }), [events, projected, ranked, targetScore]);

  const uiHints = useMemo(() => ({
    suggested_thrower_id: projected.suggestedThrowerId,
    pending_retoss: projected.pendingRetoss,
    retossed_event_ids: projected.retossedIds,
    latest_active_event_id: events.length ? events[events.length - 1].id : null,
    active_events: events,
  }), [events, projected.pendingRetoss, projected.retossedIds, projected.suggestedThrowerId]);

  const pulse = useMemo(() => ({
    team1_probability: projected.probability,
    history: projected.history,
  }), [projected.history, projected.probability]);

  const undo = useCallback(async () => {
    setEvents((prev) => prev.slice(0, -1));
    setLastToast(null);
  }, []);

  const pushEvent = useCallback((event, summary) => {
    setEvents((prev) => {
      const nextSeq = prev.length + 1;
      const item = { id: `demo-ev-${nextSeq}-${Date.now()}`, sequence: nextSeq, ...event };
      setLastToast({ id: item.id, summary, onUndo: () => setEvents((curr) => curr.slice(0, -1)) });
      return [...prev, item];
    });
  }, []);

  const recordThrow = useCallback(async ({
    throwerId,
    outcome,
    catcherId = null,
    characteristics = null,
    fifa = null,
    replayOf = null,
  }) => {
    const event = {
      kind: 'observation',
      thrower_id: throwerId,
      outcome,
      ...(catcherId ? { catcher_id: catcherId } : {}),
      ...(characteristics?.length ? { characteristics } : {}),
      ...(fifa ? { fifa } : {}),
      ...(replayOf ? { replay_of: replayOf } : {}),
    };
    pushEvent(
      event,
      summarizeThrow(DEMO_ROSTER.player_names, { throwerId, outcome, catcherId, characteristics, fifa }),
    );
  }, [pushEvent]);

  const changeThrow = useCallback(async ({
    targetEventId,
    throwerId,
    outcome,
    catcherId = null,
    characteristics = null,
    fifa = null,
  }) => {
    setEvents((prev) => {
      const snapshot = prev;
      const updated = prev.map((ev) => (ev.id === targetEventId
        ? {
            id: ev.id,
            sequence: ev.sequence,
            kind: 'observation',
            thrower_id: throwerId,
            outcome,
            ...(catcherId ? { catcher_id: catcherId } : {}),
            ...(characteristics?.length ? { characteristics } : {}),
            ...(fifa ? { fifa } : {}),
            ...(ev.replay_of ? { replay_of: ev.replay_of } : {}),
          }
        : ev));
      setLastToast({
        id: `edit-${Date.now()}`,
        summary: `Updated: ${summarizeThrow(DEMO_ROSTER.player_names, { throwerId, outcome, catcherId, characteristics, fifa })}`,
        onUndo: () => {
          setEvents(snapshot);
          setLastToast(null);
        },
      });
      return updated;
    });
  }, []);

  const removeMistake = useCallback(async (targetEventId) => {
    setEvents((prev) => {
      const snapshot = prev;
      setLastToast({
        id: `rm-${Date.now()}`,
        summary: 'Entry removed',
        onUndo: () => {
          setEvents(snapshot);
          setLastToast(null);
        },
      });
      return prev.filter((ev) => ev.id !== targetEventId);
    });
  }, []);

  const retoss = useCallback(async ({ targetEventId, throwerId }) => {
    const name = DEMO_ROSTER.player_names[throwerId] || 'Player';
    pushEvent(
      {
        kind: 'retoss_decision',
        target_event_id: targetEventId,
        thrower_id: throwerId,
        decision_basis: 'teams_agreed',
      },
      `Retoss called for ${name}`,
    );
  }, [pushEvent]);

  const catchUp = useCallback(async (score, coverage = 'partial') => {
    pushEvent({ kind: 'score_checkpoint', score, coverage }, `Score set to ${score[0]}–${score[1]}`);
  }, [pushEvent]);

  const offRoof = useCallback(async (responsiblePlayerId) => {
    const name = DEMO_ROSTER.player_names[responsiblePlayerId] || 'Player';
    pushEvent({ kind: 'off_roof', responsible_player_id: responsiblePlayerId }, `${name} off the roof (0–5)`);
  }, [pushEvent]);

  const finish = useCallback(async () => {
    pushEvent({ kind: 'completion', termination_reason: 'target_reached' }, 'Demo game finished');
  }, [pushEvent]);

  const reopen = useCallback(async () => {
    pushEvent({ kind: 'reopen' }, 'Demo game reopened');
  }, [pushEvent]);

  const reset = useCallback(() => {
    setEvents((prev) => {
      if (prev.length > 0) {
        const snapshot = prev;
        setLastToast({
          id: `reset-${Date.now()}`,
          summary: 'Demo game reset',
          onUndo: () => {
            setEvents(snapshot);
            setLastToast(null);
          },
        });
      }
      return [];
    });
  }, []);

  const toggleRanked = useCallback(async (nextRanked) => {
    const next = Boolean(nextRanked);
    setRanked(next);
    setLastToast({
      id: `ranked-${Date.now()}`,
      summary: next ? 'Switched to Ranked' : 'Switched to Unranked',
      onUndo: () => {
        setRanked(!next);
        setLastToast(null);
      },
    });
  }, []);

  return {
    isDemo: true,
    loading: false,
    busy: false,
    error: null,
    match,
    uiHints,
    pulse,
    canScore: projected.status !== 'completed',
    isJoined: true,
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
      reset,
      toggleRanked,
      join: async () => {},
      leave: async () => {},
      reload: async () => {},
    },
  };
}
