import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  WORKOUT_STATE,
  INTER_EXERCISE_REST_SECONDS,
  DEFAULT_BETWEEN_ROUND_REST_SECONDS,
  uid,
} from '../constants';
import {
  GROUP_KIND,
  canonicalSessionFromLegacyBlocks,
  initializeSetLogs,
  buildSetEntries as buildCanonicalSetEntries,
  createCanonicalExercise,
  createCanonicalGroup,
  removeSessionSet,
  restoreSessionSet,
  splitSupersetGroup,
} from '../sessionModel';

function isRestState(state) {
  return (
    state === WORKOUT_STATE.INTER_EXERCISE_REST ||
    state === WORKOUT_STATE.BETWEEN_ROUND_REST
  );
}

function withStartTimestamp(timestamps, key, startedAt) {
  return timestamps[key] ? timestamps : { ...timestamps, [key]: startedAt };
}

function hasCompletedSets(setLogs, exerciseId) {
  return (setLogs[exerciseId] || []).some((entry) => entry.completed);
}

function withoutKeys(map, keys) {
  let changed = false;
  const next = { ...map };
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key];
      changed = true;
    }
  }
  return changed ? next : map;
}

function withoutExerciseLiftKeys(map, exerciseIds) {
  let changed = false;
  const next = {};
  for (const [key, value] of Object.entries(map)) {
    const separator = key.lastIndexOf(':');
    const exerciseId = separator >= 0 ? key.slice(0, separator) : key;
    if (exerciseIds.has(exerciseId)) {
      changed = true;
    } else {
      next[key] = value;
    }
  }
  return changed ? next : map;
}

function getGroupPendingSet(group, setLogs) {
  if (!group) return null;
  let next = null;
  (group.exercises || []).forEach((exercise, exerciseIndex) => {
    const setIndex = (setLogs[exercise.id] || []).findIndex((entry) => !entry.completed);
    if (setIndex !== -1 && (!next || setIndex < next.setIndex)) {
      next = { exerciseIndex, setIndex };
    }
  });
  return next;
}

function generateRuntimeId(prefix) {
  return `${prefix}-${uid()}`;
}

function canonicalizeRuntimeSession(session, resumeProgress) {
  if (Array.isArray(resumeProgress?.groups) && resumeProgress.groups.length) {
    return {
      ...session,
      groups: resumeProgress.groups,
    };
  }
  if (Array.isArray(session?.groups) && session.groups.length) {
    return session;
  }
  return canonicalSessionFromLegacyBlocks(session || {}, { generateId: generateRuntimeId });
}

function groupsToLegacyBlocks(groups) {
  return (groups || []).map((group, index) => ({
    id: group.id || `group-${index + 1}`,
    label: group.kind === GROUP_KIND.SUPERSET
      ? `Superset ${String.fromCharCode(65 + index)}`
      : `Exercise ${index + 1}`,
    exercises: group.exercises || [],
  }));
}

function getInitialGroupIndex(resumeProgress, maxGroupIndex) {
  const restoredGroupIndex = Number(resumeProgress.groupIndex ?? resumeProgress.blockIndex);
  return Number.isInteger(restoredGroupIndex)
    ? Math.min(Math.max(restoredGroupIndex, 0), maxGroupIndex)
    : 0;
}

function updateGroupExercise(groups, exerciseId, updater) {
  return groups.map((group) => ({
    ...group,
    exercises: (group.exercises || []).map((exercise) =>
      exercise.id === exerciseId ? updater(exercise, group) : exercise
    ),
  }));
}

function getNextPendingSet(groups, setLogs, startGroupIndex) {
  for (let offset = 0; offset < groups.length; offset += 1) {
    const groupIndex = (startGroupIndex + offset) % groups.length;
    let next = null;
    groups[groupIndex].exercises.forEach((exercise, exerciseIndex) => {
      const setIndex = (setLogs[exercise.id] || []).findIndex((entry) => !entry.completed);
      if (setIndex !== -1 && (!next || setIndex < next.setIndex)) {
        next = { groupIndex, exerciseIndex, setIndex };
      }
    });
    if (next) return next;
  }
  return null;
}

function getLatestUndoableCompletedSet(groups, setLogs) {
  let latest = null;
  (groups || []).forEach((group, groupIndex) => {
    const exercises = group.exercises || [];
    const maxSets = Math.max(
      0,
      ...exercises.map((exercise) => (setLogs[exercise.id] || []).length),
    );

    for (let setIndex = 0; setIndex < maxSets; setIndex += 1) {
      exercises.forEach((exercise, exerciseIndex) => {
        const entry = (setLogs[exercise.id] || [])[setIndex];
        if (entry?.completed && !entry.skipped && (
          !latest || (entry.completedOrder ?? 0) >= (latest.completedOrder ?? 0)
        )) {
          latest = {
            groupIndex,
            exerciseIndex,
            exerciseId: exercise.id,
            setId: entry.id,
            setIndex,
            completedOrder: entry.completedOrder,
          };
        }
      });
    }
  });
  return latest;
}

/**
 * Core active-workout state machine for superset-based sessions.
 *
 * Manages:
 *  - Which block (superset pair) is active
 *  - Current state within the superset cycle (STATE 1–4)
 *  - Current round index
 *  - Per-exercise set logs (inline-editable reps/weight)
 *  - Global set progress (completed / total across entire session)
 *  - Transition logic including rest durations
 *
 * @param {object} session – Session object (matches MOCK_SESSION shape).
 * @returns active workout state + action dispatchers
 */
export function useActiveWorkout(session, { onProgress, onRestComplete } = {}) {
  const resumeProgress = session?.resumeProgress && typeof session.resumeProgress === 'object'
    ? session.resumeProgress
    : {};
  const seedSession = canonicalizeRuntimeSession(session, resumeProgress);
  const seedGroups = seedSession.groups || [];
  const maxGroupIndex = Math.max(0, seedGroups.length - 1);
  const initialGroupIndex = getInitialGroupIndex(resumeProgress, maxGroupIndex);
  const restoredRound = Number(resumeProgress.round);
  const initialRound = Number.isInteger(restoredRound) && restoredRound > 0 ? restoredRound : 1;
  const initialState = Object.values(WORKOUT_STATE).includes(resumeProgress.state)
    ? resumeProgress.state
    : WORKOUT_STATE.DOING_A1;
  const parsedStartedAt = new Date(resumeProgress.startedAt || '').getTime();
  const initialStartedAt = Number.isFinite(parsedStartedAt)
    ? new Date(parsedStartedAt).toISOString()
    : new Date().toISOString();
  const parsedRestStartedAt = new Date(resumeProgress.restStartedAt || '').getTime();
  const initialRestStartedAt = isRestState(initialState) && Number.isFinite(parsedRestStartedAt)
    ? new Date(parsedRestStartedAt).toISOString()
    : null;
  function normalizeTimestampMap(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
  // ---- group / round / state tracking ----
  const [groups, setGroups] = useState(() => seedGroups);
  const [groupIndex, setGroupIndex] = useState(() => initialGroupIndex);
  const [round, setRound] = useState(() => initialRound); // 1-indexed
  const [state, setState] = useState(() => initialState);
  const [finished, setFinished] = useState(false);
  const [finishedAt, setFinishedAt] = useState(null);
  const [startedAt] = useState(() => initialStartedAt);
  const [restStartedAt, setRestStartedAt] = useState(() => initialRestStartedAt);
  const restTokenRef = useRef(initialRestStartedAt ? 1 : 0);
  const [restToken, setRestToken] = useState(() => (initialRestStartedAt ? 1 : 0));

  // ---- set logs keyed by exercise id ----
  // { [exerciseId]: SetEntry[] }
  const [setLogs, setSetLogs] = useState(() =>
    initializeSetLogs(seedSession, resumeProgress.setLogs, { generateId: generateRuntimeId })
  );

  const initialExerciseId = seedGroups[initialGroupIndex]?.exercises[initialState === WORKOUT_STATE.DOING_A2 ? 1 : 0]?.id;
  const seedInitialTimers = initialExerciseId && !isRestState(initialState)
    && !Object.values(setLogs).some((entries) => entries.some((entry) => entry.completed));
  const [exerciseStartedAt, setExerciseStartedAt] = useState(() => {
    const timestamps = normalizeTimestampMap(resumeProgress.exerciseStartedAt);
    return seedInitialTimers ? withStartTimestamp(timestamps, initialExerciseId, startedAt) : timestamps;
  });
  const [liftStartedAt, setLiftStartedAt] = useState(() => {
    const timestamps = normalizeTimestampMap(resumeProgress.liftStartedAt);
    return seedInitialTimers ? withStartTimestamp(timestamps, `${initialExerciseId}:${initialRound}`, startedAt) : timestamps;
  });

  const [deletedSet, setDeletedSet] = useState(null);
  const deletedSetRef = useRef(null);

  // Derived: current group
  const blocks = useMemo(() => groupsToLegacyBlocks(groups), [groups]);
  const blockIndex = groupIndex;
  const currentGroup = groups[groupIndex] ?? null;
  const currentBlock = blocks[groupIndex] ?? null;
  const exerciseA1 = currentGroup?.exercises[0] ?? null;
  const exerciseA2 = currentGroup?.exercises[1] ?? null;
  const hasSecondExercise = Boolean(exerciseA2);
  // A superset's two exercises can have different set counts (e.g. 4x bench
  // paired with 3x rows). Rounds must run long enough for whichever exercise
  // has more sets, or the shorter one finishes rounds early and stalls.
  const totalRounds = Math.max(exerciseA1?.targetSets ?? 0, exerciseA2?.targetSets ?? 0);

  // Currently active exercise id (A1 while doing A1 / between-round rest,
  // A2 while doing A2 / inter-exercise rest). Used to key the persisted
  // exercise + lift-phase start timestamps so timers survive app restarts.
  const activeExerciseId = useMemo(() => {
    if (state === WORKOUT_STATE.DOING_A1) return exerciseA1?.id ?? null;
    if (state === WORKOUT_STATE.DOING_A2) return exerciseA2?.id ?? null;
    if (state === WORKOUT_STATE.INTER_EXERCISE_REST) return exerciseA2?.id ?? exerciseA1?.id ?? null;
    if (state === WORKOUT_STATE.BETWEEN_ROUND_REST) return exerciseA1?.id ?? null;
    return null;
  }, [state, exerciseA1, exerciseA2]);

  useEffect(() => {
    if (isRestState(state) || !activeExerciseId) return;
    const now = new Date().toISOString();
    setExerciseStartedAt((prev) => withStartTimestamp(prev, activeExerciseId, now));
    setLiftStartedAt((prev) => withStartTimestamp(prev, `${activeExerciseId}:${round}`, now));
  }, [activeExerciseId, round, state]);

  // ---- global progress ----
  const { completedSets, totalSets } = useMemo(() => {
    let completed = 0;
    let total = 0;
    for (const group of groups) {
      for (const ex of group.exercises) {
        const entries = setLogs[ex.id] ?? [];
        total += entries.length;
        completed += entries.filter((s) => s.completed).length;
      }
    }
    return { completedSets: completed, totalSets: total };
  }, [groups, setLogs]);
  const latestUndoableCompletedSet = useMemo(
    () => getLatestUndoableCompletedSet(groups, setLogs),
    [groups, setLogs],
  );

  // ---- rest duration for current transition ----
  const restDuration = useMemo(() => {
    if (state === WORKOUT_STATE.INTER_EXERCISE_REST) {
      return INTER_EXERCISE_REST_SECONDS;
    }
    if (state === WORKOUT_STATE.BETWEEN_ROUND_REST) {
      // Use the last completed exercise's rest value, fall back to default.
      const restSource = exerciseA2 ?? exerciseA1;
      return restSource?.restSeconds ?? DEFAULT_BETWEEN_ROUND_REST_SECONDS;
    }
    return 0;
  }, [state, exerciseA1, exerciseA2]);

  // ---- update a set's inline values ----
  const updateSet = useCallback((exerciseId, setId, field, value) => {
    setSetLogs((prev) => ({
      ...prev,
      [exerciseId]: (prev[exerciseId] || []).map((s) =>
        s.id === setId ? { ...s, [field]: value } : s
      ),
    }));
  }, []);
  const updateExerciseNote = useCallback((exerciseId, notes) => {
    setGroups((prev) => updateGroupExercise(prev, exerciseId, (exercise) => ({ ...exercise, notes })));
  }, []);

  const addSet = useCallback((exerciseId) => {
    const currentExercise = groups
      .flatMap((group) => group.exercises || [])
      .find((exercise) => exercise.id === exerciseId);
    setGroups((prevGroups) =>
      updateGroupExercise(prevGroups, exerciseId, (exercise) => {
        return { ...exercise, targetSets: Number(exercise.targetSets || 0) + 1 };
      })
    );
    setSetLogs((prev) => {
      const entries = prev[exerciseId] || [];
      const exercise = currentExercise || { id: exerciseId, targetReps: 0, targetWeight: 0, targetSets: entries.length + 1 };
      const [nextSet] = buildCanonicalSetEntries(
        { ...exercise, targetSets: 1 },
        { generateId: generateRuntimeId },
      );
      return {
        ...prev,
        [exerciseId]: [
          ...entries,
          {
            ...nextSet,
            setNumber: entries.length + 1,
          },
        ],
      };
    });
    return { ok: true };
  }, [groups]);

  const deleteSet = useCallback((exerciseId, setId) => {
    const removed = removeSessionSet(setLogs, exerciseId, setId);
    if (!removed) return { ok: false };
    const exercise = groups.flatMap(group => group.exercises || []).find(ex => ex.id === exerciseId);
    const snapshot = { ...removed.deleted, exerciseName: exercise?.name || 'Exercise' };
    deletedSetRef.current = snapshot;
    setDeletedSet(snapshot);
    setSetLogs(removed.setLogs);
    setGroups(prevGroups => updateGroupExercise(prevGroups, exerciseId, ex => ({
      ...ex,
      targetSets: removed.setLogs[exerciseId].length,
    })));
    return { ok: true };
  }, [setLogs, groups]);

  const undoDeleteSet = useCallback(() => {
    const deleted = deletedSetRef.current;
    if (!deleted) return { ok: false };
    const index = groups.findIndex(group => group.exercises?.some(ex => ex.id === deleted.exerciseId));
    deletedSetRef.current = null;
    setDeletedSet(null);
    if (index < 0) return { ok: false };
    const restored = restoreSessionSet(setLogs, deleted);
    if (restored === setLogs) return { ok: false };
    setSetLogs(restored);
    setGroups(prevGroups => updateGroupExercise(prevGroups, deleted.exerciseId, ex => ({
      ...ex, targetSets: restored[deleted.exerciseId].length,
    })));
    if (!deleted.entry.completed) {
      setFinished(false);
      setFinishedAt(null);
      setGroupIndex(index);
      setRound(restored[deleted.exerciseId].findIndex(entry => entry.id === deleted.entry.id) + 1);
      const exerciseIndex = groups[index].exercises.findIndex(ex => ex.id === deleted.exerciseId);
      setState(exerciseIndex === 0 ? WORKOUT_STATE.DOING_A1 : WORKOUT_STATE.DOING_A2);
      setRestStartedAt(null);
    }
    return { ok: true };
  }, [groups, setLogs]);

  const dismissDeletedSet = useCallback(() => {
    deletedSetRef.current = null;
    setDeletedSet(null);
  }, []);

  const undoSetDone = useCallback((exerciseId, setId) => {
    const latest = getLatestUndoableCompletedSet(groups, setLogs);
    if (!latest || latest.exerciseId !== exerciseId || latest.setId !== setId) {
      return { ok: false };
    }

    setSetLogs((prev) => ({
      ...prev,
      [exerciseId]: (prev[exerciseId] || []).map((entry) => (
        entry.id === setId ? { ...entry, completed: false, skipped: false, completedOrder: null } : entry
      )),
    }));
    setFinished(false);
    setFinishedAt(null);
    setGroupIndex(latest.groupIndex);
    setRound(latest.setIndex + 1);
    setState(latest.exerciseIndex === 0 ? WORKOUT_STATE.DOING_A1 : WORKOUT_STATE.DOING_A2);
    setRestStartedAt(null);
    return { ok: true };
  }, [groups, setLogs]);

  const addExercise = useCallback((exerciseInput = {}, options = {}) => {
    const exercise = createCanonicalExercise(
      {
        ...exerciseInput,
        id: exerciseInput.id || generateRuntimeId('exercise'),
        name: exerciseInput.name || 'New exercise',
        targetSets: exerciseInput.targetSets ?? 3,
        targetReps: exerciseInput.targetReps ?? 10,
        targetWeight: exerciseInput.targetWeight ?? 0,
        restSeconds: exerciseInput.restSeconds ?? DEFAULT_BETWEEN_ROUND_REST_SECONDS,
        workingSetSeconds: exerciseInput.workingSetSeconds,
        notes: exerciseInput.notes || '',
      },
      { generateId: generateRuntimeId },
    );
    const group = createCanonicalGroup(
      {
        id: options.groupId || generateRuntimeId('group'),
        kind: GROUP_KIND.SINGLE,
        exercises: [exercise],
      },
      { generateId: generateRuntimeId },
    );
    setGroups((prevGroups) => {
      const insertAfter = Number.isInteger(options.afterGroupIndex) ? options.afterGroupIndex : groupIndex;
      const boundedIndex = Math.min(Math.max(insertAfter, -1), prevGroups.length - 1);
      return [
        ...prevGroups.slice(0, boundedIndex + 1),
        group,
        ...prevGroups.slice(boundedIndex + 1),
      ];
    });
    setSetLogs((prev) => ({
      ...prev,
      [exercise.id]: buildCanonicalSetEntries(exercise, { generateId: generateRuntimeId }),
    }));
    return { ok: true, exercise, group };
  }, [groupIndex]);

  // Advance the state machine past the exercise slot ('A1' | 'A2') that was
  // just completed or skipped. Every set is followed by a rest period —
  // including the last set of an exercise.
  const beginRest = useCallback((nextState) => {
    restTokenRef.current += 1;
    setRestToken(restTokenRef.current);
    setRestStartedAt(new Date().toISOString());
    setState(nextState);
  }, []);

  const advancePastExercise = useCallback(
    (slot) => {
      const partnerHasPending = Boolean(
        slot === 'A1' && exerciseA2 && (setLogs[exerciseA2.id] || []).some((entry) => !entry.completed)
      );
      beginRest(partnerHasPending ? WORKOUT_STATE.INTER_EXERCISE_REST : WORKOUT_STATE.BETWEEN_ROUND_REST);
    },
    [beginRest, exerciseA2, setLogs]
  );

  // ---- mark current set done (A1 or A2) ----
  const markSetDone = useCallback(
    (exerciseId) => {
      // Find the first incomplete set for this exercise.
      const entries = setLogs[exerciseId];
      if (!entries) return;
      const idx = entries.findIndex((s) => !s.completed);
      if (idx === -1) return;

      const completedOrder = Math.max(0, ...Object.values(setLogs).flatMap((sets) =>
        sets.map((entry) => entry.completedOrder || 0)
      )) + 1;
      setSetLogs((prev) => ({
        ...prev,
        [exerciseId]: prev[exerciseId].map((s, i) =>
          i === idx ? { ...s, completed: true, completedOrder } : s
        ),
      }));

      const selectedGroupIndex = groups.findIndex((group) =>
        group.exercises.some((exercise) => exercise.id === exerciseId)
      );
      if (selectedGroupIndex === -1) return;
      const selectedGroup = groups[selectedGroupIndex];
      const exerciseIndex = selectedGroup.exercises.findIndex((exercise) => exercise.id === exerciseId);
      const partner = selectedGroup.exercises[1];
      const partnerHasPending = Boolean(
        exerciseIndex === 0 && partner && (setLogs[partner.id] || []).some((entry) => !entry.completed)
      );
      const now = new Date().toISOString();
      if (!isRestState(state) && activeExerciseId && activeExerciseId !== exerciseId) {
        const abandonedLiftKey = `${activeExerciseId}:${round}`;
        if (!(setLogs[activeExerciseId] || [])[round - 1]?.completed) {
          setLiftStartedAt((prev) => withoutKeys(prev, [abandonedLiftKey]));
        }
        setExerciseStartedAt((prev) => {
          const cleaned = hasCompletedSets(setLogs, activeExerciseId)
            ? prev
            : withoutKeys(prev, [activeExerciseId]);
          return withStartTimestamp(cleaned, exerciseId, now);
        });
      } else {
        setExerciseStartedAt((prev) => withStartTimestamp(prev, exerciseId, now));
      }
      setFinished(false);
      setFinishedAt(null);
      setGroupIndex(selectedGroupIndex);
      setRound(idx + 1);
      beginRest(partnerHasPending ? WORKOUT_STATE.INTER_EXERCISE_REST : WORKOUT_STATE.BETWEEN_ROUND_REST);
    },
    [setLogs, groups, state, activeExerciseId, round, beginRest]
  );

  // ---- manually skip the current exercise's active set ----
  // Safety valve for whenever the normal flow can't proceed (e.g. a
  // superset partner ran out of sets first) or the user just wants to
  // bypass a set/exercise without logging it as completed.
  const skipSet = useCallback(
    (exerciseId) => {
      const entries = setLogs[exerciseId];
      const idx = entries ? entries.findIndex((s) => !s.completed) : -1;
      if (idx !== -1) {
        setSetLogs((prev) => ({
          ...prev,
          [exerciseId]: prev[exerciseId].map((s, i) =>
            i === idx ? { ...s, completed: true, skipped: true } : s
          ),
        }));
      }

      if (state === WORKOUT_STATE.DOING_A1) {
        advancePastExercise('A1');
      } else if (state === WORKOUT_STATE.DOING_A2) {
        advancePastExercise('A2');
      }
    },
    [setLogs, state, advancePastExercise]
  );

  const restCompletionFiredForRef = useRef(0);
  const completeRestPeriod = useCallback((endedAtIso, { manual = false } = {}) => {
    if (!isRestState(state) || !restStartedAt || restToken === 0 || restCompletionFiredForRef.current === restToken) return;
    restCompletionFiredForRef.current = restToken;

    const partnerSetIndex = state === WORKOUT_STATE.INTER_EXERCISE_REST && exerciseA2
      ? (setLogs[exerciseA2.id] || []).findIndex((entry) => !entry.completed)
      : -1;
    const next = partnerSetIndex >= 0
      ? { groupIndex, exerciseIndex: 1, setIndex: partnerSetIndex }
      : getNextPendingSet(groups, setLogs, groupIndex);

    const deadlineMs = Date.parse(restStartedAt) + restDuration * 1000;
    setRestStartedAt(null);
    if (!next) {
      setFinishedAt(endedAtIso);
      setFinished(true);
    } else {
      const nextRound = next.setIndex + 1;
      const nextExerciseId = groups[next.groupIndex].exercises[next.exerciseIndex].id;
      setExerciseStartedAt((prev) => (
        hasCompletedSets(setLogs, nextExerciseId)
          ? withStartTimestamp(prev, nextExerciseId, endedAtIso)
          : { ...prev, [nextExerciseId]: endedAtIso }
      ));
      setLiftStartedAt((prev) => ({ ...prev, [`${nextExerciseId}:${nextRound}`]: endedAtIso }));
      setGroupIndex(next.groupIndex);
      setRound(nextRound);
      setState(next.exerciseIndex === 0 ? WORKOUT_STATE.DOING_A1 : WORKOUT_STATE.DOING_A2);
    }

    if (!manual && Date.now() - deadlineMs < 5000) {
      onRestComplete?.(deadlineMs);
    }
  }, [state, restStartedAt, restToken, exerciseA2, groupIndex, groups, setLogs, restDuration, onRestComplete]);

  const endRest = useCallback(() => {
    completeRestPeriod(new Date().toISOString(), { manual: true });
  }, [completeRestPeriod]);

  useEffect(() => {
    if (finished || !isRestState(state)) {
      if (restStartedAt !== null) {
        setRestStartedAt(null);
      }
      return;
    }
    if (!restStartedAt) {
      restTokenRef.current += 1;
      setRestToken(restTokenRef.current);
      setRestStartedAt(new Date().toISOString());
    }
  }, [finished, state, restStartedAt]);

  useEffect(() => {
    if (finished || !isRestState(state) || !restStartedAt) return undefined;
    const startMs = Date.parse(restStartedAt);
    if (!Number.isFinite(startMs)) return undefined;
    const deadline = startMs + restDuration * 1000;

    const fireIfElapsed = () => {
      const now = Date.now();
      if (now >= deadline) {
        const endedAtMs = Math.min(now, deadline);
        completeRestPeriod(new Date(endedAtMs).toISOString());
      }
    };

    let timeoutId;
    const checkDeadline = () => {
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        timeoutId = setTimeout(checkDeadline, remainingMs);
      } else {
        fireIfElapsed();
      }
    };
    timeoutId = setTimeout(checkDeadline, Math.max(0, deadline - Date.now()));
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', fireIfElapsed);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', fireIfElapsed);
      window.addEventListener('pageshow', fireIfElapsed);
    }
    return () => {
      clearTimeout(timeoutId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', fireIfElapsed);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', fireIfElapsed);
        window.removeEventListener('pageshow', fireIfElapsed);
      }
    };
  }, [finished, state, restStartedAt, restDuration, completeRestPeriod]);

  // ---- auto-advance past an exercise that has no sets left this round ----
  // When a superset's two exercises have different set counts, the shorter
  // one runs out of incomplete sets before `round` reaches `totalRounds`
  // (which now tracks the longer exercise). Without this, DOING_A1/DOING_A2
  // would show no "Done" button for that exercise and the workout would
  // stall with no way to proceed. There is nothing to rest from here (no set
  // was just performed), so jump straight to whichever phase still has work,
  // skipping the rest period entirely.
  useEffect(() => {
    if (state === WORKOUT_STATE.DOING_A1) {
      const entries = exerciseA1 ? setLogs[exerciseA1.id] : null;
      if (entries && !entries.some((s) => !s.completed)) {
        const a2Entries = hasSecondExercise && exerciseA2 ? setLogs[exerciseA2.id] : null;
        if (a2Entries && a2Entries.some((s) => !s.completed)) {
          setRound(a2Entries.findIndex((entry) => !entry.completed) + 1);
          setState(WORKOUT_STATE.DOING_A2);
        } else {
          setState(WORKOUT_STATE.BETWEEN_ROUND_REST);
        }
      }
    } else if (state === WORKOUT_STATE.DOING_A2) {
      const entries = exerciseA2 ? setLogs[exerciseA2.id] : null;
      if (entries && !entries.some((s) => !s.completed)) {
        setState(WORKOUT_STATE.BETWEEN_ROUND_REST);
      }
    }
  }, [state, exerciseA1, exerciseA2, setLogs, hasSecondExercise]);

  // ---- form cue for the active or upcoming exercise ----
  const formCue = useMemo(() => {
    if (state === WORKOUT_STATE.DOING_A1) return exerciseA1?.formCue ?? '';
    // During inter-exercise rest show A2 cue so user can read it.
    if (state === WORKOUT_STATE.INTER_EXERCISE_REST) return (exerciseA2?.formCue ?? exerciseA1?.formCue ?? '');
    if (state === WORKOUT_STATE.DOING_A2) return exerciseA2?.formCue ?? '';
    return '';
  }, [state, exerciseA1, exerciseA2]);

  // ---- footer hint text ----
  const footerHint = useMemo(() => '', []);

  useEffect(() => {
    if (!onProgress) return;
    onProgress({
      groups,
      groupIndex,
      activeExerciseIndex: activeExerciseId && currentGroup?.exercises
        ? currentGroup.exercises.findIndex((exercise) => exercise.id === activeExerciseId)
        : -1,
      phase: state,
      blocks,
      blockIndex,
      round,
      state,
      setLogs,
      startedAt,
      restStartedAt,
      exerciseStartedAt,
      liftStartedAt,
    });
  }, [onProgress, groups, groupIndex, activeExerciseId, currentGroup, blocks, blockIndex, round, state, setLogs, startedAt, restStartedAt, exerciseStartedAt, liftStartedAt]);

  const deleteGroup = useCallback((index) => {
    if (index < 0 || index >= groups.length) return;
    const removedGroup = groups[index];
    const removedIds = new Set((removedGroup?.exercises || []).map((ex) => ex.id));
    const nextGroups = groups.filter((_, i) => i !== index);
    const nextSetLogs = { ...setLogs };
    removedIds.forEach((id) => {
      delete nextSetLogs[id];
    });

    setGroups(nextGroups);
    setSetLogs(nextSetLogs);

    if (groupIndex === index) {
      const fallbackIndex = Math.min(index, Math.max(0, nextGroups.length - 1));
      const pending = nextGroups.length ? getNextPendingSet(nextGroups, nextSetLogs, fallbackIndex) : null;
      const now = new Date().toISOString();
      if (pending) {
        const nextExerciseId = nextGroups[pending.groupIndex].exercises[pending.exerciseIndex].id;
        const nextRound = pending.setIndex + 1;
        setLiftStartedAt((prev) => ({
          ...withoutExerciseLiftKeys(prev, removedIds),
          [`${nextExerciseId}:${nextRound}`]: now,
        }));
        setExerciseStartedAt((prev) => {
          const cleaned = withoutKeys(prev, removedIds);
          return hasCompletedSets(nextSetLogs, nextExerciseId)
            ? withStartTimestamp(cleaned, nextExerciseId, now)
            : { ...cleaned, [nextExerciseId]: now };
        });
        setGroupIndex(pending.groupIndex);
        setRound(nextRound);
        setState(pending.exerciseIndex === 1 ? WORKOUT_STATE.DOING_A2 : WORKOUT_STATE.DOING_A1);
      } else {
        setLiftStartedAt((prev) => withoutExerciseLiftKeys(prev, removedIds));
        setExerciseStartedAt((prev) => withoutKeys(prev, removedIds));
        setGroupIndex(fallbackIndex);
        setRound(1);
        setState(WORKOUT_STATE.DOING_A1);
      }
      setRestStartedAt(null);
      return;
    }

    setLiftStartedAt((prev) => withoutExerciseLiftKeys(prev, removedIds));
    setExerciseStartedAt((prev) => withoutKeys(prev, removedIds));
    if (groupIndex > index) {
      setGroupIndex(groupIndex - 1);
    }
  }, [groups, setLogs, groupIndex]);

  const splitGroup = useCallback((index) => {
    const updated = splitSupersetGroup(groups, index);
    if (updated === groups) return false;
    setGroups(updated);
    if (index < groupIndex) {
      setGroupIndex(groupIndex + updated.length - groups.length);
    } else if (index === groupIndex) {
      const activeOffset = groups[index].exercises.findIndex((ex) => ex.id === activeExerciseId);
      const destination = index + Math.max(0, activeOffset);
      const pending = getNextPendingSet(updated, setLogs, destination);
      setGroupIndex(pending?.groupIndex ?? destination);
      setRound((pending?.setIndex ?? 0) + 1);
      setState(WORKOUT_STATE.DOING_A1);
      setRestStartedAt(null);
    }
    return true;
  }, [groups, groupIndex, activeExerciseId, setLogs]);

  const moveGroup = useCallback((index, direction) => {
    if (direction !== -1 && direction !== 1) return;
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= groups.length) return;

    const reordered = [...groups];
    [reordered[index], reordered[nextIndex]] = [reordered[nextIndex], reordered[index]];
    setGroups(reordered);

    if (isRestState(state)) {
      if (groupIndex === index) setGroupIndex(nextIndex);
      else if (groupIndex === nextIndex) setGroupIndex(index);
      return;
    }

    if (groupIndex !== index && groupIndex !== nextIndex) return;

    const earlier = Math.min(index, nextIndex);
    const later = Math.max(index, nextIndex);
    if (groupIndex === later) {
      setGroupIndex(earlier);
      return;
    }

    const promotedPending = getGroupPendingSet(reordered[earlier], setLogs);
    if (!promotedPending) {
      setGroupIndex(later);
      return;
    }

    const now = new Date().toISOString();
    const nextExerciseId = reordered[earlier].exercises[promotedPending.exerciseIndex].id;
    const nextRound = promotedPending.setIndex + 1;
    const abandonedLiftKey = activeExerciseId && !(setLogs[activeExerciseId] || [])[round - 1]?.completed
      ? `${activeExerciseId}:${round}`
      : null;

    setLiftStartedAt((prev) => ({
      ...(abandonedLiftKey ? withoutKeys(prev, [abandonedLiftKey]) : prev),
      [`${nextExerciseId}:${nextRound}`]: now,
    }));
    setExerciseStartedAt((prev) => {
      const cleaned = activeExerciseId && !hasCompletedSets(setLogs, activeExerciseId)
        ? withoutKeys(prev, [activeExerciseId])
        : prev;
      return hasCompletedSets(setLogs, nextExerciseId)
        ? withStartTimestamp(cleaned, nextExerciseId, now)
        : { ...cleaned, [nextExerciseId]: now };
    });

    setGroupIndex(earlier);
    setRound(nextRound);
    setState(promotedPending.exerciseIndex === 1 ? WORKOUT_STATE.DOING_A2 : WORKOUT_STATE.DOING_A1);
  }, [groups, state, groupIndex, setLogs, activeExerciseId, round]);

  return {
    // State
    state,
    groups,
    groupIndex,
    blocks,
    blockIndex,
    currentGroup,
    currentBlock,
    exerciseA1,
    exerciseA2,
    round,
    totalRounds,
    finished,
    finishedAt,
    startedAt,
    restStartedAt,
    exerciseStartedAt,
    liftStartedAt,
    activeExerciseId,
    formCue,
    footerHint,
    restDuration,

    // Progress
    completedSets,
    totalSets,

    // Set data
    setLogs,
    latestUndoableCompletedSet,

    // Actions
    markSetDone,
    endRest,
    skipSet,
    updateSet,
    updateExerciseNote,
    addSet,
    deleteSet,
    deletedSet,
    undoDeleteSet,
    dismissDeletedSet,
    undoSetDone,
    addExercise,
    deleteGroup,
    moveGroup,
    splitGroup,
    deleteBlock: deleteGroup,
    moveBlock: moveGroup,
  };
}
