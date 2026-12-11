import React, { useCallback, useMemo } from 'react';
import { X } from 'lucide-react';
import { AlertDialog, AlertDialogBackdrop, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogClose } from '../../components/ui/alert-dialog';
import { Badge } from '../../components/ui/badge';
import { Button, IconButton } from '../../components/ui/button';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle, DialogClose } from '../../components/ui/dialog';
import { SearchInput } from '../../components/ui/input';
import { Progress } from '../../components/ui/progress';
import { StatusMessage } from '../../components/ui/status-message';
import { WORKOUT_STATE } from '../constants';
import { useActiveWorkout } from '../hooks/useActiveWorkout';
import { useExerciseTimers, formatClock, formatCountdownClock } from '../hooks/useExerciseTimers';
import { ExerciseBlock } from './ExerciseBlock';
import { updateExerciseMetadata, getSelectableExercises } from '../api';
import { getExerciseOverrides, setExerciseOverride, getWorkoutProfileSettings } from '../store';
import { estimateSessionTargetSeconds, normalizeRankedExercise, formatTargetReps } from '../sessionModel';

function TopTimer({ isResting, timers, activeExerciseName }) {
  const { phaseDuration, phaseElapsed } = timers;
  const clock = isResting
    ? formatCountdownClock(phaseDuration - phaseElapsed)
    : formatClock(phaseElapsed);

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge variant={isResting ? 'info' : 'accent'}>{isResting ? 'Rest' : 'Working'}</Badge>
        <p className="jk-mono whitespace-nowrap text-[32px] leading-none font-medium tabular-nums">
          {clock}
          {!isResting && (
            <span className="text-sm font-normal text-muted-foreground"> / {formatClock(phaseDuration)}</span>
          )}
        </p>
      </div>
      {activeExerciseName && <p className="font-semibold leading-tight break-words">{activeExerciseName}</p>}
    </div>
  );
}

export function FinishWorkoutModal({ open, onSave, onDiscard, onKeepGoing }) {
  const [confirmingDiscard, setConfirmingDiscard] = React.useState(false);

  React.useEffect(() => { if (open) setConfirmingDiscard(false); }, [open]);

  const handleDiscardClick = useCallback(() => {
    if (confirmingDiscard) onDiscard();
    else setConfirmingDiscard(true);
  }, [confirmingDiscard, onDiscard]);

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onKeepGoing(); }}>
      <AlertDialogBackdrop />
      <AlertDialogContent initialFocus="#keep-workout-going" finalFocus="#finish-workout">
        <div className="space-y-1">
          <AlertDialogTitle>Finish workout?</AlertDialogTitle>
          <AlertDialogDescription>
            Save the sets you logged, or discard this workout.
          </AlertDialogDescription>
        </div>
        <div className="grid gap-2">
          <Button variant="primary" onClick={onSave}>Save &amp; finish</Button>
          <Button
            variant={confirmingDiscard ? 'danger-solid' : 'danger'}
            onClick={handleDiscardClick}
            data-agent-confirm={confirmingDiscard ? 'Discard this workout and its unsaved sets?' : undefined}
          >
            {confirmingDiscard ? 'Tap again to confirm discard' : 'Discard workout'}
          </Button>
          <AlertDialogClose id="keep-workout-going">Keep going</AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function normalizeExerciseSearch(value) {
  return String(value || '').normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function matchesExerciseSearch(exercise, query) {
  const text = normalizeExerciseSearch([
    exercise.name, exercise.movementPatternLabel, exercise.equipment,
    ...(exercise.primaryMuscles || []), ...(exercise.secondaryMuscles || []),
  ].filter(Boolean).join(' '));
  const compactText = text.replaceAll(' ', '');
  return normalizeExerciseSearch(query).split(' ').filter(Boolean).every(term => {
    const variants = [term];
    if (term.length > 2 && term.endsWith('s')) variants.push(term.slice(0, -1));
    return variants.some(value => text.includes(value) || compactText.includes(value));
  });
}

export function AddExerciseModal({ open, excludedExerciseIds, onSelect, onClose }) {
  const [exercises, setExercises] = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState(null);
  const [query, setQuery] = React.useState('');

  React.useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setLoading(true);
    setExercises([]);
    setError(null);
    setQuery('');
    async function load() {
      try {
        const response = await getSelectableExercises();
        if (cancelled) return;
        setExercises((Array.isArray(response) ? response : [])
          .map(normalizeRankedExercise).filter(exercise => exercise.id && exercise.name));
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err?.message || 'Failed to load exercise library.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [open]);

  const results = useMemo(() => {
    return exercises.filter(exercise => matchesExerciseSearch(exercise, query));
  }, [exercises, query]);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogBackdrop />
      <DialogContent initialFocus="#workout-exercise-search" finalFocus="#add-workout-exercise">
        <div className="flex items-center justify-between gap-3">
          <DialogTitle id="add-exercise-title">Add exercise</DialogTitle>
          <DialogClose aria-label="Close" variant="ghost" size="icon">
            <X className="size-5" aria-hidden="true" />
          </DialogClose>
        </div>
        <SearchInput
          id="workout-exercise-search"
          aria-label="Search exercises"
          clearLabel="Clear exercise search"
          value={query}
          onValueChange={setQuery}
          placeholder="Name, muscle, or equipment"
        />
        {error && <StatusMessage tone="danger">{error}</StatusMessage>}
        {loading && !error && <StatusMessage live>Loading exercise library…</StatusMessage>}
        {!loading && !error && (
          <p role="status" aria-label="Exercise search results" className="text-sm text-muted-foreground">
            {results.length} {results.length === 1 ? 'exercise' : 'exercises'} found
          </p>
        )}
        <div className="grid gap-2">
          {!loading && !error && results.length === 0 && (
            <p className="text-sm text-muted-foreground">No matching exercises.</p>
          )}
          {results.map((exercise) => {
            const alreadyAdded = excludedExerciseIds.has(exercise.id);
            return (
              <Button
                key={exercise.id}
                type="button"
                variant="secondary"
                aria-label={`Add ${exercise.name}`}
                disabled={alreadyAdded}
                onClick={() => onSelect(exercise)}
                className="min-w-0 flex-wrap justify-between gap-1 px-3 py-2 text-start"
              >
                <span className="min-w-0">
                  <span className="block text-base break-words">{exercise.name}</span>
                  <span className="block text-xs font-normal text-muted-foreground">
                    {exercise.targetSets} × {formatTargetReps(exercise.targetReps)} ·{' '}
                    {exercise.targetWeight ? `${exercise.targetWeight} ${exercise.weightUnit || 'lb'}` : 'BW'}
                  </span>
                </span>
                {alreadyAdded && <Badge>Already in this workout</Badge>}
              </Button>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function buildInitialExerciseNotes(session) {
  const overrides = getExerciseOverrides();
  const notes = {};
  const groups = session?.groups || session?.resumeProgress?.groups || session?.blocks || session?.resumeProgress?.blocks || [];
  for (const group of groups) {
    for (const exercise of group.exercises || []) {
      if (!exercise?.id) continue;
      // The session comes from the backend, which merges in the last-saved
      // library note (see session_builder._effective_notes) — trust it first.
      // Fall back to the local override only if the session didn't carry one
      // (e.g. an older cached/offline-built session).
      notes[exercise.id] = String(exercise?.notes ?? overrides[exercise.id]?.notes ?? '');
    }
  }
  return notes;
}

export function ActiveWorkoutScreen({ session, onFinish, onCancel, onProgress }) {
  const beepAudioContextRef = React.useRef(null);

  const unlockBeepAudio = useCallback(() => {
    if (typeof window === 'undefined') return;
    const AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) return;
    if (!beepAudioContextRef.current) {
      beepAudioContextRef.current = new AudioContextImpl();
    }
    if (beepAudioContextRef.current.state === 'suspended') {
      beepAudioContextRef.current.resume().catch(() => {});
    }
  }, []);

  const playRestCompleteBeeps = useCallback((deadlineMs) => {
    if (typeof window === 'undefined') return;
    const AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) return;

    if (!beepAudioContextRef.current) {
      beepAudioContextRef.current = new AudioContextImpl();
    }

    const audioContext = beepAudioContextRef.current;
    const scheduleBeeps = () => {
      if (Number.isFinite(deadlineMs) && Date.now() - deadlineMs >= 5000) return;
      const baseTime = audioContext.currentTime;
      for (let index = 0; index < 3; index += 1) {
        const startTime = baseTime + index * 0.2;
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();

        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(880, startTime);

        gainNode.gain.setValueAtTime(0.0001, startTime);
        gainNode.gain.exponentialRampToValueAtTime(0.12, startTime + 0.01);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.14);

        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        oscillator.start(startTime);
        oscillator.stop(startTime + 0.15);
      }
    };

    if (audioContext.state === 'suspended') {
      audioContext.resume().then(scheduleBeeps).catch(() => {});
      return;
    }
    scheduleBeeps();
  }, []);

  const workout = useActiveWorkout(session, { onProgress, onRestComplete: playRestCompleteBeeps });
  const {
    state,
    groups,
    groupIndex,
    blocks,
    currentGroup,
    exerciseA1,
    exerciseA2,
    round,
    finished,
    finishedAt,
    completedSets,
    totalSets,
    startedAt,
    restStartedAt,
    exerciseStartedAt,
    liftStartedAt,
    activeExerciseId: workoutActiveExerciseId,
    formCue,
    footerHint,
    restDuration,
    setLogs,
    latestUndoableCompletedSet,
    markSetDone,
    endRest,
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
  } = workout;
  const [exerciseNotes, setExerciseNotes] = React.useState(() => buildInitialExerciseNotes(session));
  const [showFinishModal, setShowFinishModal] = React.useState(false);
  const [showAddExerciseModal, setShowAddExerciseModal] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState(null);
  const deleteTriggerRef = React.useRef(null);

  React.useEffect(() => {
    setExerciseNotes(buildInitialExerciseNotes(session));
  }, [session]);

  const isResting =
    state === WORKOUT_STATE.INTER_EXERCISE_REST ||
    state === WORKOUT_STATE.BETWEEN_ROUND_REST;

  const activeExerciseId = workoutActiveExerciseId;


  // Finish early with whatever progress has been logged so far, without
  // waiting for the state machine to naturally reach the end of the session.
  const handleSaveAndFinish = useCallback((resolvedFinishedAt = null) => {
    setShowFinishModal(false);
    const completionTime = typeof resolvedFinishedAt === 'string' && resolvedFinishedAt
      ? resolvedFinishedAt
      : new Date().toISOString();
    onFinish({
      sessionId: session?.id,
      startedAt,
      finishedAt: completionTime,
      setLogs,
      groups,
      blocks,
      exerciseNotes,
    });
  }, [onFinish, session, startedAt, setLogs, groups, blocks, exerciseNotes]);

  const handleMarkSetDone = useCallback((exerciseId) => {
    unlockBeepAudio();
    markSetDone(exerciseId);
  }, [unlockBeepAudio, markSetDone]);

  const handleDiscard = useCallback(() => {
    setShowFinishModal(false);
    onCancel();
  }, [onCancel]);

  const activeExercise = useMemo(() => {
    if (activeExerciseId === exerciseA1?.id) return exerciseA1;
    if (activeExerciseId === exerciseA2?.id) return exerciseA2;
    return null;
  }, [activeExerciseId, exerciseA1, exerciseA2]);

  const settings = getWorkoutProfileSettings();
  const workingTimePerSetSeconds = Number(settings?.workingTimePerSetSeconds) || 90;

  const [elapsedSeconds, setElapsedSeconds] = React.useState(0);
  React.useEffect(() => {
    const startMs = startedAt ? Date.parse(startedAt) : NaN;
    if (!Number.isFinite(startMs)) {
      setElapsedSeconds(0);
      return undefined;
    }

    const tick = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    };

    tick();
    const id = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    window.addEventListener('pageshow', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
      window.removeEventListener('pageshow', tick);
    };
  }, [startedAt]);

  const targetSeconds = useMemo(
    () => estimateSessionTargetSeconds({ groups }, { defaultWorkingSetSeconds: workingTimePerSetSeconds }),
    [groups, workingTimePerSetSeconds]
  );

  const timers = useExerciseTimers({
    state,
    round,
    activeExerciseId,
    activeExercise,
    restStartedAt,
    restDuration,
    workingTimePerSetSeconds,
    exerciseStartedAt,
    liftStartedAt,
  });

  React.useEffect(() => {
    return () => {
      const audioContext = beepAudioContextRef.current;
      if (audioContext?.close) {
        audioContext.close().catch(() => {});
      }
    };
  }, []);

  const handleDeleteBlock = useCallback((index, triggerId) => {
    if (groups.length <= 1) return;
    deleteTriggerRef.current = document.getElementById(triggerId);
    setDeleteTarget(groups[index]?.id ?? null);
  }, [groups]);

  const deleteIndex = groups.findIndex((group) => group.id === deleteTarget);
  const targetGroup = groups[deleteIndex];
  const deleteName = targetGroup?.exercises.map((exercise) => exercise.name).join(' + ');
  const deletingCompletedSets = targetGroup?.exercises.some(
    (exercise) => (setLogs[exercise.id] || []).some((entry) => entry.completed),
  );

  const handleMoveBlock = useCallback((index, direction) => {
    moveGroup(index, direction);
  }, [moveGroup]);

  const handleAddSet = useCallback((exerciseId) => {
    addSet(exerciseId);
  }, [addSet]);

  const handleAddExercise = useCallback(() => {
    setShowAddExerciseModal(true);
  }, []);

  const existingExerciseIds = useMemo(
    () => new Set((groups || []).flatMap((group) => (group.exercises || []).map((exercise) => exercise.id))),
    [groups],
  );

  const handleSelectExerciseToAdd = useCallback((exercise) => {
    const result = addExercise(exercise, { afterGroupIndex: groupIndex });
    if (result?.exercise?.id) {
      setExerciseNotes((prev) => ({ ...prev, [result.exercise.id]: '' }));
    }
    setShowAddExerciseModal(false);
  }, [addExercise, groupIndex]);

  const sessionNotesByExerciseId = useMemo(() => {
    const noteByExercise = {};
    const sessionGroups = session?.groups || session?.resumeProgress?.groups || session?.blocks || session?.resumeProgress?.blocks || [];
    for (const group of sessionGroups) {
      for (const exercise of group.exercises || []) {
        if (!exercise?.id) continue;
        noteByExercise[exercise.id] = String(exercise?.notes || '');
      }
    }
    return noteByExercise;
  }, [session?.groups, session?.resumeProgress?.groups, session?.blocks, session?.resumeProgress?.blocks]);

  const resolveExerciseNote = useCallback(
    (exerciseId) => {
      if (!exerciseId) return '';
      if (Object.prototype.hasOwnProperty.call(exerciseNotes, exerciseId)) {
        return exerciseNotes[exerciseId];
      }
      const overrides = getExerciseOverrides();
      return String(sessionNotesByExerciseId[exerciseId] || overrides[exerciseId]?.notes || '');
    },
    [exerciseNotes, sessionNotesByExerciseId]
  );

  const handleSaveExerciseNote = useCallback(async (exerciseId, nextNote) => {
    if (!exerciseId) return { persistedRemote: false };
    const normalizedNote = String(nextNote ?? '');
    setExerciseNotes((prev) => ({ ...prev, [exerciseId]: normalizedNote }));
    setExerciseOverride(exerciseId, { notes: normalizedNote });
    updateExerciseNote(exerciseId, normalizedNote);
    try {
      await updateExerciseMetadata(exerciseId, { notes: normalizedNote });
      return { persistedRemote: true };
    } catch (error) {
      console.warn('Workout exercise note saved locally; remote sync failed.', error);
      return { persistedRemote: false };
    }
  }, [updateExerciseNote]);

  React.useEffect(() => {
    if (finished) handleSaveAndFinish(finishedAt);
  }, [finished, finishedAt, handleSaveAndFinish]);

  if (!currentGroup) return null;

  return (
    <div className="isolate h-full min-h-0 min-w-0 overflow-y-auto overscroll-y-contain bg-background touch-pan-y [@media(min-height:420px)]:scroll-pt-32">
      <header className="mb-2 rounded-[var(--radius-lg)] border border-[color:var(--border-subtle)] bg-card px-3.5 py-3 shadow-(--shadow-sm) [@media(min-height:420px)]:sticky [@media(min-height:420px)]:top-0 [@media(min-height:420px)]:z-20">
        <div className="flex items-start justify-between gap-2">
          <TopTimer isResting={isResting} timers={timers} activeExerciseName={activeExercise?.name} />
          <div className="flex shrink-0 flex-wrap justify-end gap-1">
            {isResting && <Button variant="secondary" size="sm" onClick={endRest}>End rest</Button>}
            <Button
              variant="secondary"
              size="sm"
              id="finish-workout"
              aria-label="Review workout completion"
              onClick={() => setShowFinishModal(true)}
            >
              Finish
            </Button>
          </div>
        </div>
        <div className="mt-2 grid gap-1">
          <div className="jk-mono flex flex-wrap justify-between gap-x-2 text-xs tabular-nums text-muted-foreground">
            <span>Total {formatClock(elapsedSeconds)} / {formatClock(targetSeconds)}</span>
            <span>{completedSets} / {totalSets} sets</span>
          </div>
          <Progress value={elapsedSeconds} max={Math.max(1, targetSeconds)} aria-label="Session time budget" />
        </div>
      </header>

      {deletedSet && (
        <div className="flex items-center gap-2 border-b border-border bg-muted px-3 py-1 text-sm">
          <span role="status" className="min-w-0 flex-1">
            {deletedSet.exerciseName}: set {deletedSet.entry.setNumber} deleted
          </span>
          <Button variant="ghost" size="sm" onClick={undoDeleteSet}>Undo</Button>
          <IconButton size="icon-sm" onClick={dismissDeletedSet} aria-label="Dismiss set deletion notice">
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
      )}

      <div className="min-w-0 space-y-3 py-3">
        {formCue && <StatusMessage>{formCue}</StatusMessage>}

        {groups.map((group, groupIdx) => (
          <div key={group?.id ?? groupIdx} className="space-y-2">
            {group.kind === 'superset' && group.exercises.length > 1 && (
              <div className="flex items-center justify-between gap-2 px-1">
                <Badge>Superset</Badge>
                <Button variant="secondary" size="sm" onClick={() => splitGroup(groupIdx)}>
                  Separate exercises
                </Button>
              </div>
            )}
            {(group?.exercises || []).map((exercise, exIdx) => {
              const isCurrentGroup = groupIdx === groupIndex;
              const hasSecondExercise = Boolean(currentGroup?.exercises?.[1]);
              const triggerId = `workout-options-${exercise.id}`;
              const exerciseOptions = {
                triggerId,
                onAddSet: () => handleAddSet(exercise.id),
                ...(exIdx === 0 ? {
                  onMoveUp: () => handleMoveBlock(groupIdx, -1),
                  onMoveDown: () => handleMoveBlock(groupIdx, 1),
                  onDelete: () => handleDeleteBlock(groupIdx, triggerId),
                  canMoveUp: groups.length > 1 && groupIdx > 0,
                  canMoveDown: groups.length > 1 && groupIdx < groups.length - 1,
                  canDelete: groups.length > 1,
                } : {}),
              };
              const restAfterSetIndex = (() => {
                if (!isCurrentGroup || !isResting) return -1;
                const completedSetIndex = round - 1;
                if (state === WORKOUT_STATE.INTER_EXERCISE_REST) {
                  return exIdx === 0 ? completedSetIndex : -1;
                }
                if (state === WORKOUT_STATE.BETWEEN_ROUND_REST) {
                  if (hasSecondExercise) {
                    return exIdx === 1 ? completedSetIndex : -1;
                  }
                  return exIdx === 0 ? completedSetIndex : -1;
                }
                return -1;
              })();
              const exerciseSets = setLogs[exercise?.id] ?? [];
              return (
                <ExerciseBlock
                  key={exercise?.id ?? exIdx}
                  exercise={exercise}
                  sets={exerciseSets}
                  note={resolveExerciseNote(exercise?.id)}
                  exerciseOptions={exerciseOptions}
                  undoableSetId={latestUndoableCompletedSet?.exerciseId === exercise?.id ? latestUndoableCompletedSet.setId : null}
                  restAfterSetIndex={restAfterSetIndex}
                  restDividerSeconds={restAfterSetIndex >= 0 ? restDuration : undefined}
                  isActiveExercise={!isResting && exercise.id === activeExerciseId}
                  onDone={handleMarkSetDone}
                  onUndoSetDone={undoSetDone}
                  onUpdate={updateSet}
                  onDeleteSet={deleteSet}
                  onSaveNote={handleSaveExerciseNote}
                />
              );
            })}
          </div>
        ))}
        <Button id="add-workout-exercise" variant="secondary" onClick={handleAddExercise} className="w-full">
          Add exercise
        </Button>

        {footerHint && <p className="pt-1 text-center text-sm text-muted-foreground">{footerHint}</p>}
      </div>

      <AlertDialog open={Boolean(targetGroup)} onOpenChange={(next) => { if (!next) setDeleteTarget(null); }}>
        <AlertDialogBackdrop />
        <AlertDialogContent
          initialFocus="#cancel-exercise-deletion"
          finalFocus={() => deleteTriggerRef.current?.isConnected
            ? deleteTriggerRef.current
            : document.getElementById('add-workout-exercise')}
        >
          <AlertDialogTitle>Delete {deleteName}?</AlertDialogTitle>
          <AlertDialogDescription>
            {deletingCompletedSets
              ? 'The completed sets will also be removed from this workout.'
              : 'This will remove the exercise and its sets from this workout.'}
          </AlertDialogDescription>
          <div className="flex justify-end gap-2">
            <AlertDialogClose id="cancel-exercise-deletion">Cancel</AlertDialogClose>
            <Button
              variant="danger-solid"
              data-agent-confirm={`Delete ${deleteName} and its sets from this workout?`}
              onClick={() => {
                setDeleteTarget(null);
                deleteGroup(deleteIndex);
              }}
            >
              Delete
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>

      <FinishWorkoutModal
          open={showFinishModal}
          onSave={handleSaveAndFinish}
          onDiscard={handleDiscard}
          onKeepGoing={() => setShowFinishModal(false)}
        />

      <AddExerciseModal
          open={showAddExerciseModal}
          excludedExerciseIds={existingExerciseIds}
          onSelect={handleSelectExerciseToAdd}
          onClose={() => setShowAddExerciseModal(false)}
        />
    </div>
  );
}
