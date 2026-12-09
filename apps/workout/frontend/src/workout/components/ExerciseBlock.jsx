import React from 'react';
import { Menu, MenuContent, MenuItem, MenuTrigger, MenuSeparator } from '@ui-sdk/react/menu';
import { Check, MoreHorizontal, Trash2 } from 'lucide-react';
import { formatClock } from '../hooks/useExerciseTimers';

const SET_DELETE_WIDTH = 76;
const SET_DELETE_THRESHOLD = 38;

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
      <span className="h-px flex-1 bg-[var(--neutral-200)]" />
      <span className="jk-mono text-[12px] tabular-nums text-[var(--neutral-400)]">{label}</span>
      <span className="h-px flex-1 bg-[var(--neutral-200)]" />
    </div>
  );
}

export function SetRow({ entry, exerciseId, canUndoDone = false, onUpdate, onDone, onUndoDone, onDelete, isCurrentSet }) {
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
    <div className="relative overflow-hidden border-t border-[var(--neutral-200)] touch-pan-y">
      {onDelete && (
        <button
          type="button"
          aria-label={`Delete set ${setNumber}`}
          tabIndex={swipeOpen ? 0 : -1}
          aria-hidden={!swipeOpen}
          style={{ pointerEvents: swipeOpen ? 'auto' : 'none' }}
          onClick={() => onDelete(exerciseId, entry.id)}
          className="absolute inset-y-0 right-0 z-0 flex w-[76px] items-center justify-center gap-1 bg-[var(--accent-berry)] text-[var(--paper-50)] text-[12px] font-semibold cursor-pointer"
        >
          <Trash2 size={15} />
          Delete
        </button>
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
        style={{
          transform: `translateX(${swipeOffset}px)`,
          transition: isSwiping ? 'none' : 'transform 160ms ease-out',
        }}
        className="relative z-10 grid w-full min-w-0 grid-cols-[24px_minmax(56px,70px)_14px_minmax(52px,62px)_minmax(0,1fr)_auto] items-center gap-2 bg-[var(--paper-50)] px-2 py-1.5"
      >
        <span className="text-[14px] text-[var(--neutral-600)]">{setNumber}</span>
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
          className="h-8 min-w-0 w-full rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] text-center text-[20px]"
        />
        <span className="text-[20px] text-[var(--neutral-500)]">×</span>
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
          className="h-8 min-w-0 w-full rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] text-center text-[20px]"
        />
        <span className="min-w-0 text-[18px] text-[var(--neutral-500)] truncate">reps</span>
        {completed && skipped ? (
          <div className="h-8 w-10 rounded-[8px] bg-[var(--neutral-100)] border border-[var(--neutral-200)] flex items-center justify-center text-[10px] font-medium text-[var(--neutral-500)]">Skip</div>
        ) : completed && canUndoDone ? (
          <button
            type="button"
            aria-label={`Mark set ${setNumber} not done`}
            onClick={() => onUndoDone?.(exerciseId, entry.id)}
            className="h-8 w-10 rounded-[8px] bg-[rgba(79,121,66,0.16)] border border-[rgba(79,121,66,0.4)] flex items-center justify-center text-[var(--accent-moss)] cursor-pointer"
          >
            <Check size={15} />
          </button>
        ) : completed ? (
          <div className="h-8 w-10 rounded-[8px] bg-[rgba(79,121,66,0.16)] border border-[rgba(79,121,66,0.4)] flex items-center justify-center text-[var(--accent-moss)]"><Check size={15} /></div>
        ) : isCurrentSet ? (
          <button onClick={() => onDone(exerciseId)} className="h-8 px-3 rounded-[8px] bg-[var(--ink-950)] text-[var(--neutral-50)] text-[20px] font-semibold whitespace-nowrap cursor-pointer">Done</button>
        ) : (
          <div className="h-8 w-10 rounded-[8px] bg-[var(--neutral-100)] border border-[var(--neutral-200)]" />
        )}
      </div>
    </div>
  );
}

export function ExerciseOptionsMenu({ options, exerciseName }) {
  const hasGroupOptions = Boolean(options?.onMoveUp || options?.onMoveDown || options?.onDelete);
  if (!options?.onAddSet && !hasGroupOptions) return null;
  const actions = { up: options.onMoveUp, down: options.onMoveDown, delete: options.onDelete, add: options.onAddSet };
  const itemClass = "w-full min-h-11 px-3 py-2 text-left text-[13px] text-[var(--neutral-700)] cursor-pointer data-highlighted:bg-[var(--neutral-100)] data-highlighted:outline-2 data-highlighted:outline-[var(--neutral-600)] data-highlighted:-outline-offset-2 data-disabled:text-[var(--neutral-400)] data-disabled:cursor-not-allowed outline-none";
  return (
    <Menu onAction={(value) => actions[value]?.()}>
      <MenuTrigger
        aria-label={exerciseName ? `Options for ${exerciseName}` : "Exercise options"}
        className="h-11 w-11 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] text-[var(--neutral-600)] flex items-center justify-center cursor-pointer hover:bg-[var(--neutral-100)]"
      >
        <MoreHorizontal size={18} aria-hidden="true" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" sideOffset={4} collisionPadding={12}
        className="z-50 w-44 max-h-[var(--available-height)] overflow-y-auto rounded-[14px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] shadow-[var(--shadow-md)] p-1 outline-none">
        {hasGroupOptions && <>
          <MenuItem value="up" disabled={!options.canMoveUp} className={itemClass}>Move up</MenuItem>
          <MenuItem value="down" disabled={!options.canMoveDown} className={itemClass}>Move down</MenuItem>
          <MenuItem value="delete" disabled={!options.canDelete} className={`${itemClass} text-[var(--accent-berry)]`}>Delete</MenuItem>
          <MenuSeparator className="h-px bg-[var(--neutral-200)] my-1" />
        </>}
        {options.onAddSet && <MenuItem value="add" className={itemClass}>Add set</MenuItem>}
      </MenuContent>
    </Menu>
  );
}

export function ExerciseBlock({ exercise, sets, note = '', exerciseOptions = null, onDone, onUndoSetDone, onUpdate, onDeleteSet, onSaveNote, undoableSetId = null, restAfterSetIndex = -1 }) {
  const noteValue = String(note ?? '');
  const [draftNote, setDraftNote] = React.useState(noteValue);
  const [savingNote, setSavingNote] = React.useState(false);
  const noteFieldRef = React.useRef(null);

  const resizeNoteField = React.useCallback(() => {
    const el = noteFieldRef.current;
    if (!el) return;
    el.style.height = '0px';
    const minHeight = 38;
    el.style.height = `${Math.max(minHeight, el.scrollHeight)}px`;
  }, []);

  React.useEffect(() => {
    setDraftNote(noteValue);
  }, [exercise?.id, noteValue]);

  React.useEffect(() => {
    resizeNoteField();
  }, [draftNote, resizeNoteField]);

  if (!exercise || !sets) return null;
  const handleSaveNote = async () => {
    if (!onSaveNote || !exercise?.id) return;
    if (!noteChanged || savingNote) return;
    setSavingNote(true);
    try {
      await onSaveNote(exercise.id, draftNote);
    } catch {
      // Save is intentionally silent in the UI.
    } finally {
      setSavingNote(false);
    }
  };

  const noteChanged = draftNote !== noteValue;
  const currentSetIndex = sets.findIndex((s) => !s.completed);

  return (
    <div role="region" aria-label={exercise.name} className="w-full min-w-0">
      <div className="px-2 py-2">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-[26px] font-semibold leading-tight mt-1 break-words">{exercise.name}</p>
          </div>
          <div className="shrink-0">
            <ExerciseOptionsMenu options={exerciseOptions} exerciseName={exercise.name} />
          </div>
        </div>
      </div>

      <div>
          {onSaveNote && (
            <div className="px-2 py-2.5 space-y-1.5">
              <textarea
                ref={noteFieldRef}
                id={`exercise-note-${exercise.id}`}
                rows={1}
                value={draftNote}
                onChange={(e) => setDraftNote(e.target.value)}
                onBlur={() => {
                  void handleSaveNote();
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                }}
                enterKeyHint="done"
                placeholder="Add cues or reminders for this exercise..."
                className="w-full resize-none overflow-hidden rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 py-2 text-[13px] leading-[1.35] text-[var(--neutral-700)] placeholder:text-[var(--neutral-400)] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-200)]"
              />
            </div>
          )}
          {sets.map((entry, idx) => (
            <React.Fragment key={entry.id}>
              <SetRow
                entry={entry}
                exerciseId={exercise.id}
                canUndoDone={entry.id === undoableSetId}
                isCurrentSet={idx === currentSetIndex}
                onUpdate={onUpdate}
                onDone={onDone}
                onUndoDone={onUndoSetDone}
                onDelete={onDeleteSet}
              />
              {entry.completed && (idx < sets.length - 1 || idx === restAfterSetIndex || currentSetIndex === -1) && (
                <RestDivider restSeconds={exercise.restSeconds} />
              )}
            </React.Fragment>
          ))}
      </div>
    </div>
  );
}
