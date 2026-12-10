import { useState, useEffect, useMemo } from 'react';
import { WORKOUT_STATE } from '../constants';

/**
 * Timers for the currently active exercise.
 *
 * Produces two clocks (both wall-clock based so background throttling can't
 * add drift, and so they survive app restarts):
 *
 *  1. Exercise total  — elapsed since the active exercise first started,
 *     compared to its allotted budget = targetSets * (liftTime + restTime).
 *  2. Phase           — elapsed in the current lift or rest phase, compared
 *     to that phase's duration.
 *
 * Start timestamps are passed in (persisted by the workout hook) rather than
 * tracked in refs here, mirroring the old rest-timer implementation: if the
 * app is exited and resumed, the timers continue from the stored start time
 * instead of resetting.
 */
export function useExerciseTimers({
  state,
  round,
  activeExerciseId,
  activeExercise,
  restStartedAt,
  restDuration,
  workingTimePerSetSeconds,
  exerciseStartedAt = {},
  liftStartedAt = {},
}) {
  // 1-second tick drives re-renders for the live clocks.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    const nudge = () => setTick((t) => t + 1);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', nudge);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', nudge);
      window.addEventListener('pageshow', nudge);
    }
    return () => {
      clearInterval(id);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', nudge);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', nudge);
        window.removeEventListener('pageshow', nudge);
      }
    };
  }, []);

  const isResting =
    state === WORKOUT_STATE.INTER_EXERCISE_REST ||
    state === WORKOUT_STATE.BETWEEN_ROUND_REST;

  const targetSets = Number(activeExercise?.targetSets) || 0;
  const restSeconds = Number(activeExercise?.restSeconds) || 0;
  const liftSeconds = Number(activeExercise?.workingSetSeconds ?? workingTimePerSetSeconds) || 0;

  const exerciseAllotted = useMemo(
    () => targetSets * (liftSeconds + restSeconds),
    [targetSets, liftSeconds, restSeconds],
  );

  const phase = isResting ? 'rest' : 'lift';
  const phaseDuration = isResting ? restDuration : liftSeconds;

  const exerciseStartMs = useMemo(() => {
    if (!activeExerciseId) return null;
    const stored = exerciseStartedAt[activeExerciseId];
    const parsed = stored ? Date.parse(stored) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  }, [activeExerciseId, exerciseStartedAt]);

  const phaseStartMs = useMemo(() => {
    if (isResting) {
      const parsed = restStartedAt ? Date.parse(restStartedAt) : NaN;
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (!activeExerciseId) return null;
    const key = `${activeExerciseId}:${round}`;
    const stored = liftStartedAt[key];
    const parsed = stored ? Date.parse(stored) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  }, [isResting, restStartedAt, activeExerciseId, round, liftStartedAt]);

  const now = Date.now();
  const exerciseElapsed = exerciseStartMs != null ? (now - exerciseStartMs) / 1000 : 0;
  const phaseElapsed = phaseStartMs != null ? (now - phaseStartMs) / 1000 : 0;

  return {
    phase,
    exerciseElapsed,
    exerciseAllotted,
    phaseElapsed,
    phaseDuration,
  };
}

/** Format seconds as M:SS (minutes unpadded, seconds padded). */
export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}
export function formatCountdownClock(totalSeconds) {
  return formatClock(Math.ceil(Math.max(0, Number(totalSeconds) || 0)));
}
