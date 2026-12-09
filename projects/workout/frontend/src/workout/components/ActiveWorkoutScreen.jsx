import React, { useCallback, useMemo } from 'react';
import { Button as SDKButton } from '@ui-sdk/react/button';
import { Input, InputGroup, InputClear } from '@ui-sdk/react/input';
import { AlertDialog, AlertDialogBackdrop, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogClose } from '@ui-sdk/react/alert-dialog';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle, DialogClose } from '@ui-sdk/react/dialog';
import { WORKOUT_STATE } from '../constants';
import { useActiveWorkout } from '../hooks/useActiveWorkout';
import { useExerciseTimers, formatClock } from '../hooks/useExerciseTimers';
import { ExerciseBlock } from './ExerciseBlock';
import { updateExerciseMetadata, getSelectableExercises } from '../api';
import { getExerciseOverrides, setExerciseOverride, getWorkoutProfileSettings } from '../store';
import { estimateSessionTargetSeconds, normalizeRankedExercise, formatTargetReps } from '../sessionModel';
import { Button } from '../../components/jk/Button';
import { StatusMessage } from '../../components/jk/StatusMessage';

function TopTimer({ isResting, restLabel, timers, activeExerciseName }) {
  if (isResting) {
    const remaining = Math.max(0, (timers?.phaseDuration ?? 0) - (timers?.phaseElapsed ?? 0));
    return (
      <div className="min-w-0">
        <p className="jk-mono text-[28px] font-medium leading-none tabular-nums text-[var(--neutral-700)]">{formatClock(remaining)}</p>
        <p className="text-[15px] font-medium leading-tight text-[var(--neutral-600)] mt-0.5">{restLabel}</p>
      </div>
    );
  }
  // Exercise ongoing — show the lift-phase timer.
  return (
    <div className="min-w-0">
      <p className="jk-mono text-[28px] font-medium leading-none tabular-nums text-[var(--neutral-700)]">
        {formatClock(timers?.phaseElapsed ?? 0)}
        <span className="text-[var(--neutral-400)] font-normal">/{formatClock(timers?.phaseDuration ?? 0)}</span>
      </p>
      <p className="text-[15px] font-medium leading-tight text-[var(--neutral-600)] mt-0.5">
        {activeExerciseName ? activeExerciseName : 'Lift'}
      </p>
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
  const buttonClass = "w-full min-h-11 rounded-[8px] px-5 py-3 font-semibold cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--neutral-600)]";

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onKeepGoing(); }}>
      <AlertDialogBackdrop className="fixed inset-0 bg-black/40" />
      <AlertDialogContent initialFocus="#keep-workout-going" finalFocus="#finish-workout"
        className="fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+1rem)] top-auto sm:inset-0 m-auto h-fit w-[calc(100vw-2rem)] max-w-[360px] max-h-[80dvh] overflow-y-auto rounded-[16px] bg-[var(--neutral-50)] text-[var(--neutral-800)] border border-[var(--neutral-200)] p-4 space-y-3 outline-none">
        <div>
          <AlertDialogTitle className="jk-display text-[20px]">Finish workout?</AlertDialogTitle>
          <AlertDialogDescription className="text-[13px] text-[var(--neutral-600)] mt-1">
            You can save your progress so far, or discard this session entirely.
          </AlertDialogDescription>
        </div>
        <div className="space-y-2">
          <SDKButton onClick={onSave} className={`${buttonClass} bg-[var(--ink-950)] text-[var(--paper-50)]`}>Save &amp; finish</SDKButton>
          <SDKButton onClick={handleDiscardClick}
            data-agent-confirm={confirmingDiscard ? 'Discard this workout and its unsaved sets?' : undefined}
            className={`${buttonClass} border border-[var(--neutral-500)] text-[var(--neutral-700)]`}>
            {confirmingDiscard ? 'Tap again to confirm discard' : 'Discard workout'}
          </SDKButton>
          <AlertDialogClose id="keep-workout-going" className={`${buttonClass} border border-[var(--neutral-500)]`}>Keep going</AlertDialogClose>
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
      <DialogBackdrop className="fixed inset-0 bg-black/40" />
      <DialogContent initialFocus="#workout-exercise-search" finalFocus="#add-workout-exercise"
        className="fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+1rem)] top-auto sm:inset-0 m-auto h-fit w-[calc(100vw-2rem)] max-w-[420px] max-h-[calc(100dvh-2rem-env(safe-area-inset-bottom))] overflow-y-auto overscroll-contain rounded-[16px] bg-[var(--neutral-50)] text-[var(--neutral-800)] border border-[var(--neutral-200)] p-4 space-y-3 outline-none">
        <div className="flex items-center justify-between gap-3">
          <DialogTitle id="add-exercise-title" className="jk-display text-[20px]">Add exercise</DialogTitle>
          <DialogClose aria-label="Close" className="min-h-11 px-2 text-[14px] text-[var(--neutral-600)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--neutral-600)]">Cancel</DialogClose>
        </div>
        <InputGroup className="flex shrink-0 min-w-0 items-center rounded-[8px] border border-[var(--neutral-500)] bg-[var(--paper-50)] focus-within:outline-2 focus-within:outline-[var(--neutral-600)]">
          <Input type="search" id="workout-exercise-search" aria-label="Search exercises"
            value={query} onValueChange={setQuery}
            placeholder="Search by name, muscle, pattern, or equipment"
            className="min-w-0 flex-1 h-11 bg-transparent px-3 text-[16px] text-[var(--neutral-800)] placeholder:text-[var(--neutral-600)] outline-none" />
          <InputClear aria-label="Clear exercise search" className="h-11 w-11 shrink-0 text-[var(--neutral-700)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--neutral-600)]">×</InputClear>
        </InputGroup>
        {error && <StatusMessage tone="danger">{error}</StatusMessage>}
        {loading && !error && <StatusMessage>Loading exercise library...</StatusMessage>}
        {!loading && !error && <p role="status" aria-label="Exercise search results" className="text-[13px] text-[var(--neutral-600)]">{results.length} {results.length === 1 ? 'exercise' : 'exercises'} found</p>}
        <div className="space-y-2">
          {!loading && !error && results.length === 0 && (
            <p className="text-[13px] text-[var(--neutral-600)]">No matching exercises.</p>
          )}
          {results.map((exercise) => (
            <SDKButton
              aria-label={`Add ${exercise.name}`}
              key={exercise.id}
              type="button"
              disabled={excludedExerciseIds.has(exercise.id)}
              onClick={() => onSelect(exercise)}
              className="w-full rounded-[14px] border border-[var(--neutral-200)] bg-[var(--paper-50)] px-3 py-2 text-left cursor-pointer data-disabled:cursor-default data-disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-[var(--neutral-600)]"
            >
              <p className="text-[16px] font-semibold text-[var(--neutral-800)]">{exercise.name}</p>
              {excludedExerciseIds.has(exercise.id) && <p className="text-[13px] text-[var(--neutral-600)]">Already in this workout</p>}
              <p className="text-[12px] text-[var(--neutral-600)]">
                {exercise.targetSets} × {formatTargetReps(exercise.targetReps)} ·{' '}
                {exercise.targetWeight ? `${exercise.targetWeight} ${exercise.weightUnit || 'lb'}` : 'BW'}
              </p>
            </SDKButton>
          ))}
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
  const workout = useActiveWorkout(session, { onProgress });
  const {
    state,
    groups,
    groupIndex,
    blocks,
    currentGroup,
    exerciseA1,
    exerciseA2,
    round,
    totalRounds,
    finished,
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

  React.useEffect(() => {
    setExerciseNotes(buildInitialExerciseNotes(session));
  }, [session]);

  const isResting =
    state === WORKOUT_STATE.INTER_EXERCISE_REST ||
    state === WORKOUT_STATE.BETWEEN_ROUND_REST;

  const beepAudioContextRef = React.useRef(null);
  const restBeepFiredForRef = React.useRef(null);

  const playRestCompleteBeeps = useCallback(() => {
    if (typeof window === 'undefined') return;
    const AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) return;

    if (!beepAudioContextRef.current) {
      beepAudioContextRef.current = new AudioContextImpl();
    }

    const audioContext = beepAudioContextRef.current;
    const scheduleBeeps = () => {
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

  const activeExerciseId = workoutActiveExerciseId;


  // Finish early with whatever progress has been logged so far, without
  // waiting for the state machine to naturally reach the end of the session.
  const handleSaveAndFinish = useCallback(() => {
    setShowFinishModal(false);
    onFinish({
      sessionId: session?.id,
      startedAt,
      finishedAt: new Date().toISOString(),
      setLogs,
      groups,
      blocks,
      exerciseNotes,
    });
  }, [onFinish, session, startedAt, setLogs, groups, blocks, exerciseNotes]);

  const handleDiscard = useCallback(() => {
    setShowFinishModal(false);
    onCancel({ skipConfirm: true });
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
    return () => clearInterval(id);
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

  // Rest is no longer manually dismissed, so the audio cue moves to firing
  // once the visible countdown actually reaches 0:00, instead of on a tap.
  React.useEffect(() => {
    if (!isResting || !restStartedAt) return;
    if (restBeepFiredForRef.current === restStartedAt) return;
    const remaining = (timers?.phaseDuration ?? 0) - (timers?.phaseElapsed ?? 0);
    if (remaining > 0) return;
    restBeepFiredForRef.current = restStartedAt;
    playRestCompleteBeeps();
  }, [isResting, restStartedAt, timers?.phaseElapsed, timers?.phaseDuration, playRestCompleteBeeps]);

  React.useEffect(() => {
    return () => {
      const audioContext = beepAudioContextRef.current;
      if (audioContext?.close) {
        audioContext.close().catch(() => {});
      }
    };
  }, []);

  const handleDeleteBlock = useCallback((index) => {
    if (blocks.length <= 1) {
      window.alert('You cannot delete the only remaining block. Cancel the workout if you want to start over.');
      return;
    }
    const target = blocks[index];
    const hasCompleted = (target?.exercises || []).some(
      (ex) => (setLogs[ex.id] || []).some((entry) => entry.completed),
    );
    const message = hasCompleted
      ? 'Delete this block? Its completed sets will be removed.'
      : 'Delete this block?';
    if (!window.confirm(message)) return;
    deleteGroup(index);
  }, [blocks, deleteGroup, setLogs]);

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
    if (finished) handleSaveAndFinish();
  }, [finished, handleSaveAndFinish]);

  if (!currentGroup) return null;
  const progressPercent = targetSeconds > 0 ? Math.min(100, (elapsedSeconds / targetSeconds) * 100) : 0;

  return (
    <div className="h-full w-full max-w-full bg-[var(--paper-50)] text-[var(--neutral-800)] flex flex-col overflow-hidden overscroll-none touch-pan-y">
      <div className="shrink-0 min-w-0 px-4 py-3 border-b border-[var(--neutral-200)]">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            {groups.length > 1 && (
              <p className="jk-mono-label text-[10px] text-[var(--neutral-500)]">
                Exercise {groupIndex + 1} of {groups.length}
              </p>
            )}
            <TopTimer
              isResting={isResting}
              restLabel="Rest"
              timers={timers}
              activeExerciseName={activeExercise?.name}
            />
            <p className="mt-1 text-[12px] font-medium text-[var(--neutral-600)] tabular-nums">
              Total {formatClock(elapsedSeconds)} / {formatClock(targetSeconds)}
            </p>
          </div>
          <div className="shrink-0 flex flex-col items-end gap-2">
            <div className="flex items-center gap-1.5">
              <SDKButton aria-label="Review workout completion" id="finish-workout" onClick={() => setShowFinishModal(true)} className="mt-0.5 min-h-11 rounded-[8px] border border-[var(--neutral-500)] px-4 py-2 text-[14px] font-semibold text-[var(--neutral-700)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--neutral-600)]">
                Finish
              </SDKButton>
            </div>
          </div>
        </div>
        <div className="h-1 mt-2 rounded-full bg-[var(--neutral-200)] overflow-hidden">
          <div className="h-full bg-[var(--ink-950)]" style={{ width: `${progressPercent}%` }} />
        </div>
      </div>

      {deletedSet && (
        <div role="status" className="shrink-0 flex items-center gap-3 border-b border-[var(--neutral-200)] bg-[var(--neutral-100)] px-4 py-2 text-[13px]">
          <span className="min-w-0 flex-1">
            {deletedSet.exerciseName}: set {deletedSet.entry.setNumber} deleted
          </span>
          <button type="button" onClick={undoDeleteSet} className="font-semibold underline cursor-pointer">Undo</button>
          <button type="button" onClick={dismissDeletedSet} aria-label="Dismiss set deletion notice" className="px-2 py-1 cursor-pointer">×</button>
        </div>
      )}

      <main className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden overscroll-y-contain p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] space-y-3 [-webkit-overflow-scrolling:touch]">
        {formCue && <div className="rounded-[8px] bg-[var(--neutral-100)] p-3 text-[14px] text-[var(--neutral-700)]">{formCue}</div>}

        {groups.map((group, groupIdx) => (
          <div key={group?.id ?? groupIdx} className="space-y-2">
            {group.kind === 'superset' && group.exercises.length > 1 && (
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-[12px] text-[var(--neutral-500)]">Superset</span>
                <Button variant="secondary" size="sm" onClick={() => splitGroup(groupIdx)}>
                  Separate exercises
                </Button>
              </div>
            )}
            {groups.length > 1 && groupIdx > 0 && (
              <div className="pt-1">
                <div className="h-px w-full bg-[var(--neutral-200)]" />
              </div>
            )}
            {(group?.exercises || []).map((exercise, exIdx) => {
              const isCurrentGroup = groupIdx === groupIndex;
              const hasSecondExercise = Boolean(currentGroup?.exercises?.[1]);
              const exerciseOptions = {
                onAddSet: () => handleAddSet(exercise.id),
                ...(exIdx === 0 ? {
                  onMoveUp: () => handleMoveBlock(groupIdx, -1),
                  onMoveDown: () => handleMoveBlock(groupIdx, 1),
                  onDelete: () => handleDeleteBlock(groupIdx),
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
                  onDone={markSetDone}
                  onUndoSetDone={undoSetDone}
                  onUpdate={updateSet}
                  onDeleteSet={deleteSet}
                  onSaveNote={handleSaveExerciseNote}
                />
              );
            })}
          </div>
        ))}
        <SDKButton id="add-workout-exercise" onClick={handleAddExercise} className="w-full min-h-11 rounded-[8px] border border-[var(--neutral-300)] px-5 py-3 font-semibold cursor-pointer">
          Add exercise
        </SDKButton>

        {footerHint && <p className="text-center text-[14px] text-[var(--neutral-600)] pt-1">{footerHint}</p>}
      </main>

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
