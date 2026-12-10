import React from 'react';
import { Menu, MenuContent, MenuItem, MenuTrigger, MenuSeparator } from '../../components/ui/menu';
import { Check, MoreHorizontal, Trash2 } from 'lucide-react';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { TextArea } from '../../components/ui/input';
import { formatTargetReps } from '../sessionModel';
import { formatClock } from '../hooks/useExerciseTimers';

const SET_DELETE_WIDTH = 76;
const SET_DELETE_THRESHOLD = 38;
const setColumns = 'grid-cols-[1.75rem_minmax(0,1.3fr)_minmax(0,1fr)_4.75rem] items-center gap-2 px-2';
const setInputClass = 'h-11 w-full min-w-0 rounded-[var(--radius-md)] border border-input bg-card px-1 text-center text-base tabular-nums text-card-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
const completedClass = 'border-[color:var(--status-success-border)] bg-[var(--status-success-bg)] text-[color:var(--accent-text)]';

function shouldIgnoreSwipeStart(target) {
  return Boolean(target?.closest?.('textarea, select, button, a, [contenteditable="true"]'));
}

function toNonNegativeNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function RestDivider({ restSeconds }) {
  const label = formatClock(Number(restSeconds) || 0);
  return (
    <div className="flex items-center gap-2 px-2 py-1 select-none">
      <span className="h-px flex-1 bg-border" />
      <span className="jk-mono text-[12px] tabular-nums text-muted-foreground">{label}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

export function SetRow({ entry, exerciseId, canUndoDone = false, onUpdate, onDone, onUndoDone, onDelete, isCurrentSet, isActiveSet = isCurrentSet }) {
  const { completed, skipped, setNumber, actualWeight, actualReps } = entry;

  const [weightDraft, setWeightDraft] = React.useState(String(actualWeight ?? ''));
  const [repsDraft, setRepsDraft] = React.useState(String(actualReps ?? ''));
  const [swipeOffset, setSwipeOffset] = React.useState(0);
  const [isSwiping, setIsSwiping] = React.useState(false);
  const weightFocusedRef = React.useRef(false);
  const repsFocusedRef = React.useRef(false);
  const swipeRef = React.useRef(null);
  const suppressClickUntilRef = React.useRef(0);

  React.useEffect(() => {
    setSwipeOffset(0);
    setIsSwiping(false);
    swipeRef.current = null;
  }, [entry.id]);

  React.useEffect(() => {
    if (!weightFocusedRef.current) {
      setWeightDraft(String(actualWeight ?? ''));
    }
  }, [actualWeight]);

  React.useEffect(() => {
    if (!repsFocusedRef.current) {
      setRepsDraft(String(actualReps ?? ''));
    }
  }, [actualReps]);

  const commitWeight = () => {
    const raw = weightDraft.trim();
    const val = raw === '' ? 0 : toNonNegativeNumber(raw);
    if (val !== actualWeight) {
      onUpdate(exerciseId, entry.id, 'actualWeight', val);
    }
  };

  const commitReps = () => {
    const raw = repsDraft.trim();
    const val = raw === '' ? 0 : toNonNegativeNumber(raw);
    if (val !== actualReps) {
      onUpdate(exerciseId, entry.id, 'actualReps', val);
    }
  };

  const releaseCapture = (event) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handlePointerDown = (event) => {
    if (!onDelete || event.isPrimary === false || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if (shouldIgnoreSwipeStart(event.target)) return;
    swipeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffset: swipeOffset,
      offset: swipeOffset,
      dragging: false,
      cancelled: false,
      target: event.target,
    };
  };

  const handlePointerMove = (event) => {
    const swipe = swipeRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId || swipe.cancelled) return;
    const dx = event.clientX - swipe.startX;
    const dy = event.clientY - swipe.startY;
    if (!swipe.dragging) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
        swipe.cancelled = true;
        return;
      }
      if (Math.abs(dx) < 10 || Math.abs(dx) <= Math.abs(dy)) return;
      swipe.dragging = true;
      setIsSwiping(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
      if (swipe.target === globalThis.document?.activeElement) swipe.target.blur?.();
    }
    event.preventDefault();
    swipe.offset = Math.min(0, Math.max(-SET_DELETE_WIDTH, swipe.startOffset + dx));
    setSwipeOffset(swipe.offset);
  };

  const finishSwipe = (event) => {
    const swipe = swipeRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId) return;
    const cancelled = swipe.cancelled || event.type === 'pointercancel';
    const offset = cancelled ? swipe.startOffset : swipe.offset;
    setSwipeOffset(offset <= -SET_DELETE_THRESHOLD ? -SET_DELETE_WIDTH : 0);
    if (swipe.dragging) suppressClickUntilRef.current = Date.now() + 500;
    setIsSwiping(false);
    swipeRef.current = null;
    releaseCapture(event);
  };

  const swipeOpen = swipeOffset === -SET_DELETE_WIDTH;

  return (
    <div className="relative overflow-hidden border-t border-border touch-pan-y">
      {onDelete && (
        <Button
          type="button"
          variant="danger-solid"
          size="sm"
          aria-label={`Delete set ${setNumber}`}
          tabIndex={swipeOpen ? 0 : -1}
          aria-hidden={!swipeOpen}
          style={{ pointerEvents: swipeOpen ? 'auto' : 'none' }}
          onClick={() => onDelete(exerciseId, entry.id)}
          className="absolute inset-y-0 right-0 w-[76px] gap-1 px-1"
        >
          <Trash2 size={15} aria-hidden="true" />
          Delete
        </Button>
      )}
      <div
        role="group"
        aria-label={`Set ${setNumber}. Swipe left or press Left Arrow for delete options.`}
        tabIndex={onDelete ? 0 : undefined}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'ArrowLeft' && onDelete) {
            event.preventDefault();
            setSwipeOffset(-SET_DELETE_WIDTH);
          } else if (event.key === 'Escape' || event.key === 'ArrowRight') {
            setSwipeOffset(0);
          }
        }}
        onClickCapture={(event) => {
          if (Date.now() < suppressClickUntilRef.current) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishSwipe}
        onPointerCancel={finishSwipe}
        style={{ transform: `translateX(${swipeOffset}px)`, transition: isSwiping ? 'none' : undefined }}
        className={`relative grid w-full min-w-0 py-1.5 outline-ring focus-visible:outline-2 focus-visible:-outline-offset-2 transition-transform duration-150 ease-out motion-reduce:transition-none ${setColumns} ${isActiveSet ? 'bg-accent ring-1 ring-[color:var(--status-success-border)] ring-inset' : 'bg-card'}`}
      >
        <span className="jk-mono text-center text-sm tabular-nums text-muted-foreground">{setNumber}</span>
        <input
          type="number"
          inputMode="decimal"
          min="0"
          step="0.5"
          aria-label={`Weight for set ${setNumber}`}
          value={weightDraft}
          onFocus={() => { weightFocusedRef.current = true; }}
          onBlur={() => { weightFocusedRef.current = false; commitWeight(); }}
          onChange={(e) => setWeightDraft(e.target.value)}
          className={setInputClass}
        />
        <input
          type="number"
          inputMode="numeric"
          min="0"
          step="1"
          aria-label={`Reps for set ${setNumber}`}
          value={repsDraft}
          onFocus={() => { repsFocusedRef.current = true; }}
          onBlur={() => { repsFocusedRef.current = false; commitReps(); }}
          onChange={(e) => setRepsDraft(e.target.value)}
          className={setInputClass}
        />
        <div className="flex items-center justify-center">
          {completed && skipped ? (
            <Badge>Skipped</Badge>
          ) : completed && canUndoDone ? (
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label={`Mark set ${setNumber} not done`}
              title="Undo set completion"
              onClick={() => onUndoDone?.(exerciseId, entry.id)}
              className={completedClass}
            >
              <Check size={17} aria-hidden="true" />
            </Button>
          ) : completed ? (
            <span className={`inline-flex size-11 items-center justify-center rounded-[var(--radius-md)] border ${completedClass}`}>
              <Check size={17} aria-hidden="true" />
              <span className="sr-only">Completed</span>
            </span>
          ) : isCurrentSet ? (
            <Button
              variant={isActiveSet ? 'primary' : 'secondary'}
              onClick={() => onDone(exerciseId)}
              className="min-h-11 px-3.5"
            >
              Done
            </Button>
          ) : (
            <span className="text-muted-foreground" aria-label="Pending">—</span>
          )}
        </div>
      </div>
    </div>
  );
}

export function ExerciseOptionsMenu({ options, exerciseName }) {
  const hasGroupOptions = Boolean(options?.onMoveUp || options?.onMoveDown || options?.onDelete);
  if (!options?.onAddSet && !hasGroupOptions) return null;
  const actions = { up: options.onMoveUp, down: options.onMoveDown, delete: options.onDelete, add: options.onAddSet };
  return (
    <Menu onAction={(value) => actions[value]?.()}>
      <MenuTrigger id={options.triggerId} aria-label={exerciseName ? `Options for ${exerciseName}` : 'Exercise options'} size="icon">
        <MoreHorizontal size={18} aria-hidden="true" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" collisionPadding={12}>
        {hasGroupOptions && (
          <>
            <MenuItem value="up" disabled={!options.canMoveUp}>Move up</MenuItem>
            <MenuItem value="down" disabled={!options.canMoveDown}>Move down</MenuItem>
            <MenuItem value="delete" disabled={!options.canDelete} destructive>Delete</MenuItem>
            <MenuSeparator />
          </>
        )}
        {options.onAddSet && <MenuItem value="add">Add set</MenuItem>}
      </MenuContent>
    </Menu>
  );
}

export function ExerciseBlock({ exercise, sets, note = '', exerciseOptions = null, onDone, onUndoSetDone, onUpdate, onDeleteSet, onSaveNote, undoableSetId = null, restAfterSetIndex = -1, restDividerSeconds, isActiveExercise = true }) {
  const noteValue = String(note ?? '');
  const [draftNote, setDraftNote] = React.useState(noteValue);
  const [savingNote, setSavingNote] = React.useState(false);

  React.useEffect(() => {
    setDraftNote(noteValue);
  }, [exercise?.id, noteValue]);

  if (!exercise || !sets) return null;
  const handleSaveNote = async () => {
    if (!onSaveNote || !exercise?.id) return;
    if (!noteChanged || savingNote) return;
    setSavingNote(true);
    try {
      await onSaveNote(exercise.id, draftNote);
    } catch (error) {
      console.warn('Failed to save workout exercise note.', error);
    } finally {
      setSavingNote(false);
    }
  };

  const noteChanged = draftNote !== noteValue;
  const currentSetIndex = sets.findIndex((s) => !s.completed);

  const weightUnit = exercise.weightUnit || 'lb';

  return (
    <Card role="region" aria-label={exercise.name} className="min-w-0 gap-2! p-2.5!">
      <div className="flex items-start justify-between gap-2 px-2">
        <div className="min-w-0">
          <h2 className="jk-display text-2xl leading-tight break-words">{exercise.name}</h2>
          <p className="text-sm text-muted-foreground">
            {formatTargetReps(exercise.targetReps)} reps
            {exercise.targetWeight > 0 && ` · ${exercise.targetWeight} ${weightUnit}`}
            {exercise.restSeconds > 0 && ` · ${formatClock(exercise.restSeconds)} rest`}
          </p>
        </div>
        <ExerciseOptionsMenu options={exerciseOptions} exerciseName={exercise.name} />
      </div>

      <div>
        <div className={`grid ${setColumns} pb-1 text-center text-xs font-semibold text-muted-foreground`}>
          <span>Set</span>
          <span>Weight ({weightUnit})</span>
          <span>Reps</span>
          <span>Status</span>
        </div>
        {sets.map((entry, idx) => (
          <React.Fragment key={entry.id}>
            <SetRow
              entry={entry}
              exerciseId={exercise.id}
              canUndoDone={entry.id === undoableSetId}
              isCurrentSet={idx === currentSetIndex}
              isActiveSet={isActiveExercise && idx === currentSetIndex}
              onUpdate={onUpdate}
              onDone={onDone}
              onUndoDone={onUndoSetDone}
              onDelete={onDeleteSet}
            />
            {entry.completed && (idx < sets.length - 1 || idx === restAfterSetIndex || currentSetIndex === -1) && (
              <RestDivider restSeconds={idx === restAfterSetIndex && Number.isFinite(restDividerSeconds) ? restDividerSeconds : exercise.restSeconds} />
            )}
          </React.Fragment>
        ))}
      </div>

      {onSaveNote && (
        <TextArea
          id={`exercise-note-${exercise.id}`}
          aria-label={`Notes for ${exercise.name}`}
          rows={1}
          value={draftNote}
          onValueChange={setDraftNote}
          onBlur={() => { void handleSaveNote(); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
          enterKeyHint="done"
          placeholder="Notes"
          className="field-sizing-content max-h-32 min-h-11! bg-muted!"
        />
      )}
    </Card>
  );
}
