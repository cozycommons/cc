import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActiveWorkoutScreen } from './components/ActiveWorkoutScreen';
import { SessionCompleteSummary } from './components/SessionCompleteSummary';
import { StatusMessage } from '../components/ui/status-message';
import {
  clearActiveWorkoutSession,
  saveActiveWorkoutSession,
  saveSession as saveSessionRemote,
} from './api';
import { MOCK_SESSION } from './constants';
import { saveSession as saveSessionLocal } from './store';
import {
  clearCurrentSessionSnapshot,
  saveCompletedSessionSnapshot,
  saveCurrentSessionSnapshot,
  toActiveSessionPersistencePayload,
} from './sessionPersistence';
import { legacyBlocksFromCanonicalSession } from './sessionModel';

// Format a Date (or date-like value) as a local YYYY-MM-DD string.
// IMPORTANT: do not use `.toISOString()` here — it converts to UTC, so a
// workout finished late in the evening (local) would roll over to the next
// day in UTC and get saved against the wrong calendar date. We want the
// user's local calendar date instead.
function toLocalDateString(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getSessionBlocks(session, result = null) {
  if (Array.isArray(result?.blocks) && result.blocks.length) return result.blocks;
  if (Array.isArray(result?.groups)) return legacyBlocksFromCanonicalSession(result);
  if (Array.isArray(session?.blocks) && session.blocks.length) return session.blocks;
  if (Array.isArray(session?.groups) && session.groups.length) {
    return legacyBlocksFromCanonicalSession(session);
  }
  return [];
}

function buildExerciseLookup(blocks) {
  const exercises = new Map();
  blocks.forEach((block) => {
    (block.exercises || []).forEach((exercise) => {
      if (exercise?.id) exercises.set(exercise.id, exercise);
    });
  });
  return exercises;
}

function toCompletePayload(result, note, effectiveSession) {
  const blocks = getSessionBlocks(effectiveSession, result);
  const exerciseById = buildExerciseLookup(blocks);
  const completedSets = [];
  Object.entries(result.setLogs || {}).forEach(([exerciseId, entries]) => {
    entries.forEach((entry) => {
      if (!entry.completed || entry.skipped) return;
      const exercise = exerciseById.get(exerciseId);
      completedSets.push({
        exercise_id: exerciseId,
        set_number: entry.setNumber,
        weight: entry.actualWeight,
        weight_unit: exercise?.weightUnit || 'lb',
        reps: entry.actualReps,
        target_weight: entry.targetWeight,
        target_reps: entry.targetReps,
      });
    });
  });

  return {
    session_id: result.sessionId,
    completed_sets: completedSets,
    started_at: result.startedAt,
    finished_at: result.finishedAt,
    date: toLocalDateString(result.finishedAt),
    note: note || '',
    time_budget: effectiveSession?.timeBudget || 'medium',
    exercise_notes: result.exerciseNotes || {},
  };
}


function formatDuration(startedAt, finishedAt) {
  const start = new Date(startedAt).getTime();
  const end = new Date(finishedAt).getTime();
  const minutes = Math.max(1, Math.round((end - start) / 60000));
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function toLocalSessionRecord(result, effectiveSession, payload) {
  const completedSetCounts = Object.fromEntries(
    Object.entries(result?.setLogs || {}).map(([exerciseId, entries]) => [
      exerciseId,
      (entries || []).filter((entry) => entry.completed && !entry.skipped).length,
    ]),
  );
  const blocks = getSessionBlocks(effectiveSession, result);
  const exercises = blocks.flatMap((block) =>
    (block.exercises || []).map((exercise) => {
      return {
        exerciseId: exercise.id,
        name: exercise.name,
        targetSets: exercise.targetSets ?? completedSetCounts[exercise.id] ?? 0,
        completedSets: completedSetCounts[exercise.id] ?? 0,
        targetWeight: exercise.targetWeight ?? 0,
        primaryMuscles: exercise.primaryMuscles ?? [],
        secondaryMuscles: exercise.secondaryMuscles ?? [],
        movementPattern: exercise.movementPattern ?? null,
      };
    }),
  );
  const startTime = result?.startedAt || new Date().toISOString();
  const finishTime = result?.finishedAt || startTime;
  const durationMs = new Date(finishTime).getTime() - new Date(startTime).getTime();
  const totalTime = Math.max(1, Math.round((Number.isFinite(durationMs) ? durationMs : 0) / 60000));

  return {
    ...payload,
    id: payload.session_id,
    startTime,
    finishedAt: finishTime,
    totalTime,
    exercises,
    blocks,
    groups: result?.groups ?? effectiveSession?.groups ?? [],
    source: effectiveSession?.source || null,
    title: effectiveSession?.title || effectiveSession?.name || 'Workout Session',
    setLogs: result?.setLogs || {},
    tomorrow: effectiveSession?.tomorrow || 'rest',
    timeBudget: effectiveSession?.timeBudget || 'medium',
  };
}

export default function ActiveWorkoutFlow({ session, onExit }) {
  const effectiveSession = session ?? MOCK_SESSION;
  const [phase, setPhase] = useState('active');
  const completionRef = useRef(null);
  const [result, setResult] = useState(null);
  const [syncWarning, setSyncWarning] = useState(false);
  const [retryingSync, setRetryingSync] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [latestProgress, setLatestProgress] = useState(null);
  const lastPayloadRef = useRef(null);
  const saveWorkoutResult = useCallback((workoutResult) => {
    if (!workoutResult) return;
    setSaveError(null);
    setSyncWarning(false);
    try {
      const payload = toCompletePayload(workoutResult, '', effectiveSession);
      lastPayloadRef.current = payload;
      const localRecord = toLocalSessionRecord(workoutResult, effectiveSession, payload);
      saveSessionLocal(localRecord);
      saveCompletedSessionSnapshot(payload.session_id, localRecord);
      clearCurrentSessionSnapshot();

      void saveSessionRemote(payload).catch((syncErr) => {
        console.warn('Workout saved locally; remote sync failed.', syncErr);
        setSyncWarning(true);
      });
      if (payload.session_id) {
        void clearActiveWorkoutSession(payload.session_id).catch((clearErr) => {
          console.warn('Failed to clear active workout session after completion.', clearErr);
        });
      }
    } catch (err) {
      setSaveError(err.message || 'Failed to save workout.');
    }
  }, [effectiveSession]);

  const handleRetrySync = useCallback(async () => {
    const payload = lastPayloadRef.current;
    if (!payload || retryingSync) return;
    setRetryingSync(true);
    try {
      await saveSessionRemote(payload);
      setSyncWarning(false);
    } catch (syncErr) {
      console.warn('Retry remote workout save failed.', syncErr);
      setSyncWarning(true);
    } finally {
      setRetryingSync(false);
    }
  }, [retryingSync]);

  const handleFinish = useCallback((workoutResult) => {
    if (completionRef.current) return;
    completionRef.current = workoutResult;
    setResult(workoutResult);
    setPhase('summary');
    saveWorkoutResult(workoutResult);
  }, [saveWorkoutResult]);
  const handleProgress = useCallback((progressSnapshot) => {
    setLatestProgress(progressSnapshot);
  }, []);

  useEffect(() => {
    if (phase !== 'active' || !effectiveSession?.id || !latestProgress) return;
    const snapshot = saveCurrentSessionSnapshot(effectiveSession, latestProgress);
    const payload = toActiveSessionPersistencePayload(snapshot ?? effectiveSession, latestProgress);
    if (!payload) return;

    void saveActiveWorkoutSession(payload).catch((error) => {
      console.warn('Failed to persist active workout progress to backend.', error);
    });
  }, [phase, effectiveSession, latestProgress]);

  const handleCancel = useCallback(() => {
    clearCurrentSessionSnapshot();
    if (effectiveSession?.id) {
      void clearActiveWorkoutSession(effectiveSession.id).catch((error) => {
        console.warn('Failed to clear active workout session on cancel.', error);
      });
    }
    onExit();
  }, [effectiveSession, onExit]);

  const summary = useMemo(() => {
    if (!result) return null;
    const title = effectiveSession?.title || effectiveSession?.name || 'Workout Session';
    const totalSets = Object.values(result.setLogs || {}).reduce(
      (acc, entries) => acc + entries.filter((entry) => entry.completed && !entry.skipped).length,
      0,
    );
    const tonnage = Object.values(result.setLogs || {}).reduce((acc, entries) => {
      return (
        acc +
        entries.reduce((subtotal, entry) => {
          if (!entry.completed || entry.skipped) return subtotal;
          const weight = Number(entry.actualWeight ?? entry.targetWeight ?? 0);
          const reps = Number(entry.actualReps ?? entry.targetReps ?? 0);
          return subtotal + weight * reps;
        }, 0)
      );
    }, 0);

    return {
      title,
      durationLabel: formatDuration(result.startedAt, result.finishedAt),
      totalSets,
      tonnage: Math.round(tonnage),
    };
  }, [effectiveSession, result]);

  const handleDone = useCallback(() => {
    onExit();
  }, [onExit]);

  if (phase === 'active') {
    return (
      <ActiveWorkoutScreen
        session={effectiveSession}
        onFinish={handleFinish}
        onCancel={handleCancel}
        onProgress={handleProgress}
      />
    );
  }

  return (
    <div>
      <SessionCompleteSummary
        summary={summary}
        syncWarning={syncWarning}
        retryingSync={retryingSync}
        onRetrySync={handleRetrySync}
        onDone={handleDone}
      />
      {saveError && (
        <div className="mt-3">
          <StatusMessage tone="danger">Failed to save: {saveError}</StatusMessage>
        </div>
      )}
    </div>
  );
}
