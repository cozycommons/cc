import { DEFAULT_WEEKLY_SET_TARGETS } from './store';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getExerciseLibrary,
  getCalendarMonth,
  getWeeklySummary,
  listActivityLog,
  logLift,
  updateLiftActivity,
  logMuayThai,
  logRun,
  deleteActivity,
} from './api';
import { ChevronDown, ChevronLeft, ChevronRight, Plus, X } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '../components/ui/alert-dialog.jsx';
import { Badge } from '../components/ui/badge.jsx';
import { Button, IconButton } from '../components/ui/button.jsx';
import { Card, CardTitle } from '../components/ui/card.jsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible.jsx';
import { Field, Select, TextInput } from '../components/ui/input.jsx';
import { Progress } from '../components/ui/progress.jsx';
import { StatusMessage } from '../components/ui/status-message.jsx';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const ACTIVITY_STYLE = {
  lift: 'w-2.5 bg-[var(--activity-lift)]',
  mt: 'w-1.5 rotate-45 bg-[var(--activity-mt)]',
  run: 'w-1.5 rounded-full bg-[var(--activity-run)]',
};

const ACTIVITY_LABEL = {
  lift: 'Lift',
  mt: 'Muay Thai',
  run: 'Run',
};

const DAY_FORMAT = new Intl.DateTimeFormat('en-US', {
  weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
});
const ACTIVITY_DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  month: 'long', day: 'numeric', year: 'numeric',
});

const WEEKLY_SET_TARGETS = DEFAULT_WEEKLY_SET_TARGETS;
const WEEKLY_MUSCLE_GROUPS = Object.keys(WEEKLY_SET_TARGETS);
const MONTH_SWIPE_MIN_DISTANCE_PX = 60;
const MONTH_SWIPE_MAX_VERTICAL_RATIO = 0.8;

function useMonthSwipeNavigation({ onPreviousMonth, onNextMonth }) {
  const pointerStartRef = useRef(null);
  const suppressNextClickRef = useRef(false);

  const resetPointer = useCallback(() => {
    pointerStartRef.current = null;
  }, []);

  const onPointerDown = useCallback((event) => {
    if (event.button !== undefined && event.button !== 0) return;
    if (event.isPrimary === false) return;
    pointerStartRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  }, []);

  const onPointerUp = useCallback((event) => {
    const start = pointerStartRef.current;
    resetPointer();
    if (!start || start.pointerId !== event.pointerId) return;

    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const isHorizontalSwipe = (
      absX >= MONTH_SWIPE_MIN_DISTANCE_PX &&
      absY <= absX * MONTH_SWIPE_MAX_VERTICAL_RATIO
    );

    if (!isHorizontalSwipe) return;
    suppressNextClickRef.current = true;
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 250);
    }
    if (dx < 0) {
      onNextMonth();
    } else {
      onPreviousMonth();
    }
  }, [onNextMonth, onPreviousMonth, resetPointer]);

  const onClickCapture = useCallback((event) => {
    if (!suppressNextClickRef.current) return;
    suppressNextClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return {
    onPointerDown,
    onPointerUp,
    onPointerCancel: resetPointer,
    onClickCapture,
    style: { touchAction: 'pan-y' },
  };
}
function createManualLiftSet() {
  return {
    id: `manual-set-${crypto.randomUUID().slice(0, 8)}`,
    reps: '',
    weight: '',
  };
}

function createManualLiftExercise() {
  return {
    id: `manual-exercise-${crypto.randomUUID().slice(0, 8)}`,
    exerciseId: '',
    weightUnit: 'lb',
    sets: [createManualLiftSet()],
  };
}

function getDaysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}

function getFirstDayOfWeek(year, month) {
  return new Date(year, month, 1).getDay();
}

function toIsoDate(year, monthIndex, day) {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
function calendarMonthKey(year, monthIndex) {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
}
function toSundayWeekStartIso(year, monthIndex, day) {
  const localDate = new Date(year, monthIndex, day);
  const weekStart = new Date(localDate);
  weekStart.setDate(localDate.getDate() - localDate.getDay());
  return toIsoDate(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate());
}
function getMonthDateRangeIso(year, monthIndex) {
  return {
    startDate: toIsoDate(year, monthIndex, 1),
    endDate: toIsoDate(year, monthIndex, getDaysInMonth(year, monthIndex)),
  };
}

function normalizeActivityType(activityType) {
  if (activityType === 'muay_thai') return 'mt';
  return activityType;
}

function toNumberOrNull(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toPositiveNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function toPositiveInteger(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function toNonNegativeNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function toUiCompletedSet(setEntry, index, fallbackExerciseId = null, fallbackExerciseName = null) {
  const seconds = toNumberOrNull(setEntry.seconds);
  const isRestSet = seconds != null && seconds > 0 && toNumberOrNull(setEntry.reps) === 0;
  const exerciseId = setEntry.exercise_id
    || (isRestSet ? (fallbackExerciseId || 'rest') : `exercise-${index + 1}`);
  return {
    id: `${exerciseId}-${setEntry.set_number || index + 1}`,
    exerciseId,
    exerciseName: setEntry.exercise_name || (isRestSet ? (fallbackExerciseName || 'Rest') : exerciseId),
    setNumber: toNumberOrNull(setEntry.set_number) || index + 1,
    reps: toNumberOrNull(setEntry.reps),
    weight: toNumberOrNull(setEntry.weight),
    weightUnit: setEntry.weight_unit || 'lb',
    seconds,
    isRestSet,
    sequenceIndex: index,
  };
}

function groupSetsByExercise(completedSets) {
  const grouped = new Map();
  for (const setEntry of completedSets) {
    if (!grouped.has(setEntry.exerciseId)) {
      grouped.set(setEntry.exerciseId, {
        exerciseId: setEntry.exerciseId,
        exerciseName: setEntry.exerciseName,
        sets: [],
      });
    }
    grouped.get(setEntry.exerciseId).sets.push(setEntry);
  }
  return Array.from(grouped.values());
}

function toUiCompletedSets(completedSets) {
  const mapped = [];
  let lastExerciseId = null;
  let lastExerciseName = null;

  completedSets.forEach((setEntry, index) => {
    const normalized = toUiCompletedSet(setEntry, index, lastExerciseId, lastExerciseName);
    mapped.push(normalized);
    if (!normalized.isRestSet) {
      lastExerciseId = normalized.exerciseId;
      lastExerciseName = normalized.exerciseName;
    }
  });
  return mapped;
}

function formatLiftSetLine(setEntry, trailingRestSeconds = null) {
  const label = `Set ${setEntry.setNumber}`;
  if (setEntry.isRestSet) {
    return `${label}: Rest ${setEntry.seconds}s`;
  }
  const reps = setEntry.reps == null ? null : `${setEntry.reps} reps`;
  const weight = setEntry.weight == null ? null : `${setEntry.weight} ${setEntry.weightUnit}`;
  const effort =
    reps && weight ? `${reps} @ ${weight}` : (reps || weight);
  const restSeconds = trailingRestSeconds ?? ((setEntry.seconds != null && setEntry.seconds > 0) ? setEntry.seconds : null);
  if (effort && restSeconds != null) return `${label}: ${effort} • Rest ${restSeconds}s`;
  if (effort) return `${label}: ${effort}`;
  if (restSeconds != null) return `${label}: Rest ${restSeconds}s`;
  return label;
}

function toExerciseSetLines(sets) {
  const ordered = [...sets].sort((a, b) => a.sequenceIndex - b.sequenceIndex);
  const consumedRestIndices = new Set();
  const lines = [];

  ordered.forEach((setEntry, index) => {
    if (setEntry.isRestSet) return;
    let trailingRestSeconds = null;
    // Prefer matching on set number when available, but fall back to the next
    // unconsumed rest entry because some payloads send incorrect rest set_number values.
    for (let i = index + 1; i < ordered.length; i += 1) {
      const candidate = ordered[i];
      if (
        candidate.isRestSet
        && !consumedRestIndices.has(i)
        && candidate.setNumber === setEntry.setNumber
      ) {
        trailingRestSeconds = candidate.seconds;
        consumedRestIndices.add(i);
        break;
      }
    }
    if (trailingRestSeconds == null) {
      for (let i = index + 1; i < ordered.length; i += 1) {
        const candidate = ordered[i];
        if (candidate.isRestSet && !consumedRestIndices.has(i)) {
          trailingRestSeconds = candidate.seconds;
          consumedRestIndices.add(i);
          break;
        }
      }
    }
    lines.push(formatLiftSetLine(setEntry, trailingRestSeconds));
  });

  ordered.forEach((setEntry, index) => {
    if (setEntry.isRestSet && !consumedRestIndices.has(index)) {
      lines.push(formatLiftSetLine(setEntry));
    }
  });

  return lines;
}

function toUiActivity(entry) {
  return {
    id: entry.id,
    type: normalizeActivityType(entry.activity_type),
    date: entry.date,
    duration: Number(entry.duration_minutes || 0),
    distance: entry.distance == null ? null : Number(entry.distance),
    distanceUnit: entry.distance_unit || 'miles',
    sessionType: entry.session_type || null,
    sessionId: entry.session_id || null,
    note: entry.note || '',
    completedSets: Array.isArray(entry.completed_sets)
      ? toUiCompletedSets(entry.completed_sets)
      : [],
  };
}

function ActivityMarker({ type }) {
  return <span aria-hidden="true" className={`inline-block h-1.5 shrink-0 ${ACTIVITY_STYLE[type]}`} />;
}

function DayCell({ date, activities, isToday, isSelected, onSelect, selectedDayRef }) {
  if (!date) return <div aria-hidden="true" />;
  const day = date.getDate();
  const activityTypes = [...new Set(activities.map((item) => item.type).filter((type) => ACTIVITY_LABEL[type]))];
  const activitySummary = activityTypes.map((type) => ACTIVITY_LABEL[type]).join(', ');
  const dateLabel = DAY_FORMAT.format(date);

  return (
    <Button
      ref={isSelected ? selectedDayRef : undefined}
      variant={isSelected ? 'primary' : 'secondary'}
      className={`relative min-w-0 px-0! tabular-nums ${isToday && !isSelected ? 'border-primary font-bold' : ''}`}
      aria-label={activitySummary ? `${dateLabel} — ${activitySummary}` : dateLabel}
      aria-current={isToday ? 'date' : undefined}
      aria-pressed={isSelected}
      onClick={() => onSelect(day)}
    >
      {day}
      {activityTypes.length > 0 && (
        <span className="absolute inset-x-0 bottom-1 flex justify-center gap-1">
          {activityTypes.map((type) => <ActivityMarker key={type} type={type} />)}
        </span>
      )}
    </Button>
  );
}

function ActivityCard({ item, onDelete, onEdit, editDisabled }) {
  const workingSets = item.completedSets.filter((entry) => !entry.isRestSet);
  const tonnageByUnit = new Map();
  for (const entry of workingSets) {
    if (entry.weight > 0 && entry.reps > 0) {
      tonnageByUnit.set(entry.weightUnit, (tonnageByUnit.get(entry.weightUnit) ?? 0) + entry.weight * entry.reps);
    }
  }
  const metrics = [
    item.duration ? `${item.duration} min` : null,
    item.type === 'run' && item.distance
      ? `${item.distance} ${['km', 'kilometers'].includes(item.distanceUnit) ? 'km' : 'mi'}`
      : null,
    item.type === 'mt' ? item.sessionType : null,
    workingSets.length ? `${workingSets.length} ${workingSets.length === 1 ? 'set' : 'sets'}` : null,
    ...Array.from(tonnageByUnit, ([unit, total]) => `${total.toLocaleString('en-US')} ${unit} total`),
  ].filter(Boolean);

  return (
    <Card className="gap-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge><ActivityMarker type={item.type} />{ACTIVITY_LABEL[item.type] || 'Activity'}</Badge>
        <div className="flex gap-1">
          {item.type === 'lift' && item.sessionId && (
            <Button variant="ghost" disabled={editDisabled} onClick={() => onEdit(item)}>Edit</Button>
          )}
          <Button
            variant="ghost"
            className="text-[color:var(--danger-text)]"
            onClick={(event) => onDelete(item, event.currentTarget)}
          >
            Delete
          </Button>
        </div>
      </div>
      {metrics.length > 0 && (
        <p className="jk-mono text-xs tabular-nums text-muted-foreground">{metrics.join(' · ')}</p>
      )}
      {item.completedSets.length > 0 && (
        <div className="grid gap-2">
          {groupSetsByExercise(item.completedSets).map((exercise) => (
            <div key={exercise.exerciseId}>
              <p className="text-sm font-semibold">{exercise.exerciseName}</p>
              <ul className="jk-mono grid gap-0.5 text-xs tabular-nums text-muted-foreground">
                {toExerciseSetLines(exercise.sets).map((line, index) => <li key={index}>{line}</li>)}
              </ul>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function WeeklyMuscleCoverage({ weeklyMuscleGroups }) {
  const groupsByMuscle = new Map(
    (weeklyMuscleGroups || []).map((group) => [group.muscle_group, group]),
  );
  const groups = WEEKLY_MUSCLE_GROUPS.map((muscleGroup) => {
    const source = groupsByMuscle.get(muscleGroup);
    const exerciseSetBreakdown = (Array.isArray(source?.exercise_set_breakdown)
      ? source.exercise_set_breakdown
      : []
    )
      .map((exercise) => {
        const setsLogged = Number(exercise?.sets_logged || 0);
        if (!Number.isFinite(setsLogged) || setsLogged <= 0) return null;
        const exerciseId = String(exercise?.exercise_id || exercise?.exercise_name || '');
        const exerciseName = String(exercise?.exercise_name || exerciseId || 'Unknown exercise');
        return {
          exercise_id: exerciseId,
          exercise_name: exerciseName,
          sets_logged: setsLogged,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.sets_logged - a.sets_logged || a.exercise_name.localeCompare(b.exercise_name));
    return {
      muscle_group: muscleGroup,
      sets_logged: Number(source?.sets_logged || 0),
      weekly_target: Number(source?.weekly_target ?? WEEKLY_SET_TARGETS[muscleGroup]),
      exercise_set_breakdown: exerciseSetBreakdown,
    };
  });

  return (
    <Card className="gap-2 p-3">
      <CardTitle>Weekly volume</CardTitle>
      <div className="grid gap-1">
        {groups.map((group) => {
          const logged = Math.max(0, group.sets_logged || 0);
          const target = Math.max(0, group.weekly_target || 0);
          const breakdown = group.exercise_set_breakdown;
          const values = (
            <>
              <span className="text-left">{group.muscle_group}</span>
              <span className="jk-mono ml-auto text-xs tabular-nums text-muted-foreground">{logged} / {target}</span>
            </>
          );
          return (
            <Collapsible key={group.muscle_group} className="border-t border-border pb-2">
              {breakdown.length > 0 ? (
                <CollapsibleTrigger
                  className="group w-full justify-start gap-2 px-1"
                  aria-label={`Exercise breakdown for ${group.muscle_group}`}
                >
                  {values}
                  <ChevronDown size={16} className="transition-transform group-data-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
                </CollapsibleTrigger>
              ) : (
                <div className="flex min-h-11 items-center gap-2 px-1 text-sm font-semibold">{values}</div>
              )}
              <Progress
                value={Math.min(logged, target)}
                max={Math.max(1, target)}
                aria-label={`${group.muscle_group} weekly set coverage`}
                getValueLabel={() => `${logged} of ${target} sets`}
              />
              {breakdown.length > 0 && (
                <CollapsibleContent>
                  <ul className="mt-2 grid gap-1 rounded-[var(--radius-md)] bg-muted p-2 text-sm">
                    {breakdown.map((exercise) => (
                      <li key={exercise.exercise_id} className="flex justify-between gap-2">
                        <span>{exercise.exercise_name}</span>
                        <span className="jk-mono shrink-0 text-xs tabular-nums text-muted-foreground">
                          {exercise.sets_logged} {exercise.sets_logged === 1 ? 'set' : 'sets'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CollapsibleContent>
              )}
            </Collapsible>
          );
        })}
      </div>
    </Card>
  );
}

function LogInput({ label, onValueChange, ...props }) {
  return (
    <Field label={label} className="min-w-0 content-start">
      <TextInput className="tabular-nums" onValueChange={onValueChange} {...props} />
    </Field>
  );
}

export default function Calendar() {
  const today = useMemo(() => new Date(), []);
  const [viewYear, setViewYear] = useState(today.getFullYear());
  const [viewMonth, setViewMonth] = useState(today.getMonth());
  const [selectedDay, setSelectedDay] = useState(() => today.getDate());
  const [logForm, setLogForm] = useState(null);
  const [liftDuration, setLiftDuration] = useState('');
  const [liftNote, setLiftNote] = useState('');
  const [liftExercises, setLiftExercises] = useState(() => [createManualLiftExercise()]);
  const [editingLift, setEditingLift] = useState(null);
  const [liftDate, setLiftDate] = useState('');
  const liftFormRef = useRef(null);
  const [exerciseLibrary, setExerciseLibrary] = useState([]);
  const [loadingExerciseLibrary, setLoadingExerciseLibrary] = useState(false);
  const [mtDuration, setMtDuration] = useState('');
  const [mtType, setMtType] = useState('technical');
  const [runDistance, setRunDistance] = useState('');
  const [runDuration, setRunDuration] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteError, setDeleteError] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const deleteTriggerRef = useRef(null);
  const selectedDayRef = useRef(null);
  const deletedRef = useRef(false);
  const [monthActivitiesByKey, setMonthActivitiesByKey] = useState({});
  const [activityLog, setActivityLog] = useState(null);
  const [weeklyMuscleGroups, setWeeklyMuscleGroups] = useState([]);
  const [loadingMonth, setLoadingMonth] = useState(false);
  const [savingLog, setSavingLog] = useState(false);
  const [calendarError, setCalendarError] = useState(null);
  const [detailsError, setDetailsError] = useState(null);
  const [weeklyError, setWeeklyError] = useState(null);
  const [logError, setLogError] = useState(null);
  const prevWeeklyReferenceDateRef = useRef(null);
  const loadedDetailsRef = useRef(null);
  const currentMonthKey = useMemo(() => calendarMonthKey(viewYear, viewMonth), [viewYear, viewMonth]);
  const monthActivitiesByDay = useMemo(
    () => monthActivitiesByKey[currentMonthKey] || {},
    [currentMonthKey, monthActivitiesByKey],
  );
  const exerciseOptions = useMemo(() => (
    (exerciseLibrary || [])
      .map((exercise) => ({
        id: String(exercise?.id || ''),
        name: String(exercise?.name || exercise?.id || ''),
      }))
      .filter((exercise) => exercise.id && exercise.name)
      .sort((a, b) => a.name.localeCompare(b.name))
  ), [exerciseLibrary]);

  useEffect(() => {
    let cancelled = false;

    async function loadMonthData() {
      setLoadingMonth(true);
      setCalendarError(null);
      try {
        const monthResponse = await getCalendarMonth(viewYear, viewMonth + 1);
        if (cancelled) return;

        const byDay = {};
        for (const day of monthResponse?.days || []) {
          const dateKey = String(day?.date || '');
          const dayNumber = Number(dateKey.split('-')[2]);
          if (!dayNumber) continue;
          const mappedActivities = (day.activities || []).map((activityType, index) => ({
            id: `${dateKey}-${activityType}-${index}`,
            type: normalizeActivityType(activityType),
            date: dateKey,
          }));
          if (mappedActivities.length) {
            byDay[dayNumber] = mappedActivities;
          }
        }
        setMonthActivitiesByKey((prev) => ({ ...prev, [currentMonthKey]: byDay }));
      } catch (error) {
        if (cancelled) return;
        setCalendarError(error?.message || 'Failed to load calendar data.');
        setMonthActivitiesByKey((prev) => ({ ...prev, [currentMonthKey]: {} }));
      } finally {
        if (!cancelled) setLoadingMonth(false);
      }
    }

    loadMonthData();
    return () => {
      cancelled = true;
    };
  }, [currentMonthKey, refresh, viewMonth, viewYear]);

  const hasSelectedDay = selectedDay !== null;

  useEffect(() => {
    const loaded = loadedDetailsRef.current;
    if (loaded?.key === currentMonthKey && loaded.refresh === refresh) return;
    let cancelled = false;
    setDetailsError(null);

    async function loadActivityDetails() {
      const { startDate, endDate } = getMonthDateRangeIso(viewYear, viewMonth);
      try {
        const response = await listActivityLog({
          startDate,
          endDate,
          limit: null,
          forceRefresh: refresh !== (loaded?.refresh ?? 0),
        });
        if (cancelled) return;
        loadedDetailsRef.current = { key: currentMonthKey, refresh };
        setActivityLog({ key: currentMonthKey, entries: (response || []).map(toUiActivity) });
      } catch (error) {
        if (cancelled) return;
        setDetailsError(error?.message || 'Failed to load activity details.');
      }
    }

    if (hasSelectedDay) {
      void loadActivityDetails();
      return () => { cancelled = true; };
    }

    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(loadActivityDetails, { timeout: 1200 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(id);
      };
    }

    const id = window.setTimeout(loadActivityDetails, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [currentMonthKey, hasSelectedDay, refresh, viewMonth, viewYear]);

  const weeklyReferenceDate = useMemo(() => {
    const fallbackDay = selectedDay || (viewYear === today.getFullYear() && viewMonth === today.getMonth() ? today.getDate() : 1);
    return toSundayWeekStartIso(viewYear, viewMonth, fallbackDay);
  }, [selectedDay, today, viewMonth, viewYear]);

  useEffect(() => {
    let cancelled = false;
    const weekChanged = prevWeeklyReferenceDateRef.current !== weeklyReferenceDate;
    prevWeeklyReferenceDateRef.current = weeklyReferenceDate;

    async function loadWeeklyData() {
      // Clear immediately only when week actually changes.
      if (weekChanged) setWeeklyMuscleGroups([]);
      setWeeklyError(null);
      try {
        const response = await getWeeklySummary(weeklyReferenceDate, { forceRefresh: refresh > 0 });
        if (cancelled) return;
        setWeeklyMuscleGroups(response?.muscle_groups || []);
      } catch (error) {
        if (cancelled) return;
        setWeeklyError(error?.message || 'Failed to load weekly summary.');
        setWeeklyMuscleGroups([]);
      }
    }

    loadWeeklyData();
    return () => {
      cancelled = true;
    };
  }, [weeklyReferenceDate, refresh]);

  const selectedDateKey = useMemo(
    () => (selectedDay ? toIsoDate(viewYear, viewMonth, selectedDay) : null),
    [selectedDay, viewYear, viewMonth]
  );

  const daysInMonth = getDaysInMonth(viewYear, viewMonth);
  const firstDay = getFirstDayOfWeek(viewYear, viewMonth);
  const isCurrentMonth = viewYear === today.getFullYear() && viewMonth === today.getMonth();

  const cells = [];
  for (let i = 0; i < firstDay; i += 1) cells.push(null);
  for (let d = 1; d <= daysInMonth; d += 1) cells.push(d);

  const hasActivityDetails = activityLog?.key === currentMonthKey;
  const selectedActivities = hasActivityDetails
    ? activityLog.entries.filter((item) => item.date === selectedDateKey)
    : [];

  const requestDelete = (item, trigger) => {
    deleteTriggerRef.current = trigger;
    deletedRef.current = false;
    setDeleteError(null);
    setDeleteTarget(item);
  };

  const handleDeleteActivity = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteActivity(deleteTarget.id);
      deletedRef.current = true;
      setDeleteTarget(null);
      setActivityLog((previous) => previous && ({
        ...previous,
        entries: previous.entries.filter((item) => item.id !== deleteTarget.id),
      }));
      if (editingLift?.id === deleteTarget.id) {
        resetLiftForm();
        setLogForm(null);
      }
      setRefresh((previous) => previous + 1);
    } catch (error) {
      setDeleteError(error?.message || 'Could not delete activity. Try again.');
    } finally {
      setDeleting(false);
    }
  };

  useEffect(() => {
    if (logForm !== 'lift' || exerciseLibrary.length) return;
    let cancelled = false;
    setLoadingExerciseLibrary(true);
    getExerciseLibrary()
      .then((response) => {
        if (cancelled) return;
        setExerciseLibrary(Array.isArray(response) ? response : []);
      })
      .catch((error) => {
        if (cancelled) return;
        setLogError(error?.message || 'Failed to load exercises.');
      })
      .finally(() => {
        if (!cancelled) setLoadingExerciseLibrary(false);
      });
    return () => {
      cancelled = true;
    };
  }, [exerciseLibrary.length, logForm]);

  const handleSaveMuayThai = useCallback(async () => {
    const duration = toPositiveInteger(mtDuration);
    if (!duration) {
      setLogError('Enter a duration greater than 0 minutes.');
      return;
    }
    setLogError(null);
    setSavingLog(true);
    const date = selectedDay
      ? toIsoDate(viewYear, viewMonth, selectedDay)
      : toIsoDate(today.getFullYear(), today.getMonth(), today.getDate());
    try {
      await logMuayThai({
        date,
        start_time: `${date}T12:00:00`,
        duration_minutes: duration,
        session_type: mtType,
        note: '',
      });
      setMtDuration('');
      setMtType('technical');
      setLogForm(null);
      setRefresh((r) => r + 1);
    } catch (error) {
      setLogError(error?.message || 'Failed to save Muay Thai log.');
    } finally {
      setSavingLog(false);
    }
  }, [mtDuration, mtType, selectedDay, today, viewYear, viewMonth]);

  const handleSaveRun = useCallback(async () => {
    const distance = toPositiveNumber(runDistance);
    const duration = toPositiveNumber(runDuration);
    if (!distance || !duration) {
      setLogError('Enter a distance and duration greater than 0.');
      return;
    }
    setLogError(null);
    setSavingLog(true);
    const date = selectedDay
      ? toIsoDate(viewYear, viewMonth, selectedDay)
      : toIsoDate(today.getFullYear(), today.getMonth(), today.getDate());
    try {
      await logRun({
        date,
        start_time: `${date}T12:00:00`,
        distance,
        distance_unit: 'miles',
        duration_minutes: duration,
        note: '',
      });
      setRunDistance('');
      setRunDuration('');
      setLogForm(null);
      setRefresh((r) => r + 1);
    } catch (error) {
      setLogError(error?.message || 'Failed to save run log.');
    } finally {
      setSavingLog(false);
    }
  }, [runDistance, runDuration, selectedDay, today, viewYear, viewMonth]);
  const updateLiftExercise = useCallback((rowId, field, value) => {
    setLiftExercises((rows) => rows.map((row) => (
      row.id === rowId ? { ...row, [field]: value } : row
    )));
  }, []);
  const updateLiftSet = useCallback((rowId, setId, field, value) => {
    setLiftExercises((rows) => rows.map((row) => {
      if (row.id !== rowId) return row;
      return {
        ...row,
        sets: row.sets.map((setEntry) => (
          setEntry.id === setId ? { ...setEntry, [field]: value } : setEntry
        )),
      };
    }));
  }, []);

  const addLiftSet = useCallback((rowId) => {
    setLiftExercises((rows) => rows.map((row) => (
      row.id === rowId
        ? { ...row, sets: [...row.sets, createManualLiftSet()] }
        : row
    )));
  }, []);

  const removeLiftSet = useCallback((rowId, setId) => {
    setLiftExercises((rows) => rows.map((row) => {
      if (row.id !== rowId || row.sets.length <= 1) return row;
      return {
        ...row,
        sets: row.sets.filter((setEntry) => setEntry.id !== setId),
      };
    }));
  }, []);

  const addLiftExercise = useCallback(() => {
    setLiftExercises((rows) => [...rows, createManualLiftExercise()]);
  }, []);

  const removeLiftExercise = useCallback((rowId) => {
    setLiftExercises((rows) => (
      rows.length <= 1 ? rows : rows.filter((row) => row.id !== rowId)
    ));
  }, []);

  const resetLiftForm = useCallback(() => {
    setLiftDuration('');
    setLiftNote('');
    setLiftExercises([createManualLiftExercise()]);
    setEditingLift(null);
    setLiftDate('');
  }, []);

  const startEditLift = useCallback((activity) => {
    const grouped = groupSetsByExercise(
      (activity.completedSets || []).filter((setEntry) => !setEntry.isRestSet),
    );
    const rows = grouped.length
      ? grouped.map((exercise) => ({
          id: `edit-exercise-${exercise.exerciseId}-${crypto.randomUUID().slice(0, 8)}`,
          exerciseId: exercise.exerciseId,
          weightUnit: exercise.sets[0]?.weightUnit || 'lb',
          sets: exercise.sets.map((setEntry, index) => ({
            id: `edit-set-${exercise.exerciseId}-${index}-${crypto.randomUUID().slice(0, 8)}`,
            reps: setEntry.reps == null ? '' : String(setEntry.reps),
            weight: setEntry.weight == null ? '' : String(setEntry.weight),
          })),
        }))
      : [createManualLiftExercise()];
    setLiftExercises(rows);
    setLiftDuration(activity.duration ? String(Math.round(activity.duration)) : '');
    setLiftNote(activity.note || '');
    setEditingLift({ id: activity.id, sessionId: activity.sessionId, date: activity.date });
    setLiftDate(activity.date || '');
    setLogError(null);
    setLogForm('lift');
  }, []);

  useEffect(() => {
    if (editingLift && logForm === 'lift' && liftFormRef.current) {
      liftFormRef.current.scrollIntoView({ block: 'start' });
    }
  }, [editingLift, logForm]);

  const openNewLiftForm = useCallback(() => {
    resetLiftForm();
    const date = selectedDay
      ? toIsoDate(viewYear, viewMonth, selectedDay)
      : toIsoDate(today.getFullYear(), today.getMonth(), today.getDate());
    setLiftDate(date);
    setLogForm('lift');
  }, [resetLiftForm, selectedDay, today, viewYear, viewMonth]);

  const goToPreviousMonth = useCallback(() => {
    if (viewMonth === 0) {
      setViewYear((y) => y - 1);
      setViewMonth(11);
    } else {
      setViewMonth((m) => m - 1);
    }
    setSelectedDay(null);
  }, [viewMonth]);

  const goToNextMonth = useCallback(() => {
    if (viewMonth === 11) {
      setViewYear((y) => y + 1);
      setViewMonth(0);
    } else {
      setViewMonth((m) => m + 1);
    }
    setSelectedDay(null);
  }, [viewMonth]);

  const monthSwipeHandlers = useMonthSwipeNavigation({
    onPreviousMonth: goToPreviousMonth,
    onNextMonth: goToNextMonth,
  });

  const handleSaveLift = useCallback(async () => {
    const duration = toPositiveNumber(liftDuration);
    if (!duration) {
      setLogError('Enter a duration greater than 0 minutes.');
      return;
    }
    const completedSets = liftExercises.flatMap((row) => {
      if (!row.exerciseId) return [];
      return row.sets
        .map((setEntry, index) => ({
          exercise_id: row.exerciseId,
          set_number: index + 1,
          weight: toNonNegativeNumber(setEntry.weight),
          weight_unit: row.weightUnit || 'lb',
          reps: toPositiveInteger(setEntry.reps),
        }))
        .filter((setEntry) => setEntry.reps != null && setEntry.reps > 0)
        .map((setEntry) => ({
          ...setEntry,
          target_weight: setEntry.weight,
          target_reps: setEntry.reps,
        }));
    });
    if (!completedSets.length) {
      setLogError('Add at least one exercise with sets and reps.');
      return;
    }
    setLogError(null);
    setSavingLog(true);
    const fallbackDate = selectedDay
      ? toIsoDate(viewYear, viewMonth, selectedDay)
      : toIsoDate(today.getFullYear(), today.getMonth(), today.getDate());
    const date = liftDate || editingLift?.date || fallbackDate;
    try {
      if (editingLift) {
        await updateLiftActivity(editingLift.id, {
          date,
          session_id: editingLift.sessionId,
          duration_minutes: duration,
          completed_sets: completedSets,
          note: liftNote,
        });
      } else {
        await logLift({
          date,
          started_at: `${date}T12:00:00`,
          duration_minutes: duration,
          completed_sets: completedSets,
          note: liftNote,
        });
      }
      resetLiftForm();
      setLogForm(null);
      setRefresh((r) => r + 1);
    } catch (error) {
      setLogError(error?.message || 'Failed to save lift log.');
    } finally {
      setSavingLog(false);
    }
  }, [editingLift, liftDate, liftDuration, liftExercises, liftNote, resetLiftForm, selectedDay, today, viewYear, viewMonth]);

  const handleLogFormChange = (mode) => {
    setLogError(null);
    if (mode === 'lift') {
      openNewLiftForm();
      return;
    }
    resetLiftForm();
    setLogForm(mode);
  };
  const displayDate = selectedDay ? new Date(viewYear, viewMonth, selectedDay) : null;

  return (
    <div className="grid gap-4 pb-4">
      <h1 className="jk-display text-[32px] leading-none">Calendar</h1>
      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,360px)] md:grid-rows-[auto_1fr]">
        <section className="grid min-w-0 gap-2 md:col-start-1 md:row-start-1" aria-labelledby="calendar-month">
          <div className="flex items-center justify-between">
            <IconButton aria-label="Previous month" onClick={goToPreviousMonth}>
              <ChevronLeft size={20} aria-hidden="true" />
            </IconButton>
            <h2 id="calendar-month" className="jk-display text-2xl leading-tight" aria-live="polite">
              {MONTHS[viewMonth]} {viewYear}
            </h2>
            <IconButton aria-label="Next month" onClick={goToNextMonth}>
              <ChevronRight size={20} aria-hidden="true" />
            </IconButton>
          </div>
          <div {...monthSwipeHandlers} className="grid grid-cols-7 gap-1">
            {DAYS.map((label) => (
              <span key={label} aria-hidden="true" className="jk-mono text-center text-xs text-muted-foreground">{label}</span>
            ))}
            {cells.map((day, index) => (
              <DayCell
                key={day ?? `empty-${index}`}
                date={day ? new Date(viewYear, viewMonth, day) : null}
                activities={monthActivitiesByDay[day] || []}
                isToday={isCurrentMonth && day === today.getDate()}
                isSelected={day !== null && selectedDay === day}
                onSelect={setSelectedDay}
                selectedDayRef={selectedDayRef}
              />
            ))}
          </div>
          <ul className="flex flex-wrap justify-center gap-x-4 gap-y-1 py-1 text-xs text-muted-foreground" aria-label="Activity legend">
            {Object.entries(ACTIVITY_LABEL).map(([type, label]) => (
              <li key={type} className="flex items-center gap-1.5">
                <ActivityMarker type={type} />{label}
              </li>
            ))}
          </ul>
          {loadingMonth && <StatusMessage live>Loading calendar…</StatusMessage>}
          {calendarError && <StatusMessage tone="danger">Could not load calendar. {calendarError}</StatusMessage>}
        </section>

        <div className="grid min-w-0 gap-4 md:col-start-2 md:row-span-2 md:row-start-1">
          <section aria-labelledby="selected-day-heading" className="grid gap-2">
            <h2 id="selected-day-heading" className="jk-display text-xl">
              {displayDate ? DAY_FORMAT.format(displayDate) : 'Selected day'}
            </h2>
            {!displayDate && <StatusMessage>Select a day to see its activities.</StatusMessage>}
            {displayDate && (
              <>
                {detailsError && <StatusMessage tone="danger">Could not load activity details. {detailsError}</StatusMessage>}
                {!hasActivityDetails && !detailsError && <StatusMessage live>Loading activity details…</StatusMessage>}
                {hasActivityDetails && selectedActivities.length === 0 && (
                  <StatusMessage>Rest day — no activity logged.</StatusMessage>
                )}
                {selectedActivities.map((item) => (
                  <ActivityCard
                    key={item.id}
                    item={item}
                    onEdit={startEditLift}
                    editDisabled={savingLog}
                    onDelete={requestDelete}
                  />
                ))}
              </>
            )}
          </section>

          <Card className="min-w-0 gap-3 p-3">
            <CardTitle>Log activity</CardTitle>
            <div role="group" aria-label="Activity type" className="grid grid-cols-3 gap-2">
              {Object.entries(ACTIVITY_LABEL).map(([type, label]) => (
                <Button
                  key={type}
                  variant={logForm === type ? 'primary' : 'secondary'}
                  size="sm"
                  aria-pressed={logForm === type}
                  disabled={savingLog}
                  onClick={() => handleLogFormChange(logForm === type ? null : type)}
                  className="min-w-0 gap-1! px-1.5!"
                >
                  <Plus size={14} aria-hidden="true" />
                  {label}
                </Button>
              ))}
            </div>

            {logForm === 'lift' && (
              <form ref={liftFormRef} className="grid scroll-mt-3 gap-3" noValidate onSubmit={(event) => {
                event.preventDefault();
                if (!savingLog) void handleSaveLift();
              }}>
                {editingLift && (
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-semibold">Edit lift</h3>
                    <Button type="button" variant="ghost" disabled={savingLog} onClick={() => handleLogFormChange(null)}>Cancel</Button>
                  </div>
                )}
                <fieldset disabled={savingLog} className="grid min-w-0 gap-3">
                  <div className="grid grid-cols-2 gap-2">
                    <LogInput label="Workout date" type="date" value={liftDate} onValueChange={setLiftDate} className="px-2" />
                    <LogInput label="Duration (min)" type="number" min="1" inputMode="numeric" value={liftDuration} onValueChange={setLiftDuration} />
                  </div>
                  <LogInput label="Note (optional)" value={liftNote} onValueChange={setLiftNote} />
                  {liftExercises.map((row, index) => (
                    <Card key={row.id} className="min-w-0 gap-2 bg-background p-2">
                      <div className="flex items-end gap-1">
                        <Field label={`Exercise ${index + 1}`} className="min-w-0 flex-1">
                          <Select value={row.exerciseId} onChange={(event) => updateLiftExercise(row.id, 'exerciseId', event.target.value)}>
                            <option value="">{loadingExerciseLibrary ? 'Loading exercises…' : 'Select exercise'}</option>
                            {exerciseOptions.map((exercise) => (
                              <option key={exercise.id} value={exercise.id}>{exercise.name}</option>
                            ))}
                          </Select>
                        </Field>
                        <IconButton
                          type="button"
                          onClick={() => removeLiftExercise(row.id)}
                          disabled={liftExercises.length <= 1}
                          aria-label={`Remove exercise ${index + 1}`}
                          title={`Remove exercise ${index + 1}`}
                        >
                          <X size={16} aria-hidden="true" />
                        </IconButton>
                      </div>
                      {row.sets.map((setEntry, setIndex) => (
                        <fieldset key={setEntry.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-1.5">
                          <legend className="jk-mono pb-1 text-xs text-muted-foreground">Set {setIndex + 1}</legend>
                          <LogInput label="Reps" type="number" min="1" inputMode="numeric" value={setEntry.reps}
                            onValueChange={(value) => updateLiftSet(row.id, setEntry.id, 'reps', value)} />
                          <LogInput label={`Weight (${row.weightUnit || 'lb'})`} type="number" min="0" step="any" inputMode="decimal" value={setEntry.weight}
                            onValueChange={(value) => updateLiftSet(row.id, setEntry.id, 'weight', value)} />
                          <IconButton
                            type="button"
                            onClick={() => removeLiftSet(row.id, setEntry.id)}
                            disabled={row.sets.length <= 1}
                            aria-label={`Remove set ${setIndex + 1} from exercise ${index + 1}`}
                            title={`Remove set ${setIndex + 1}`}
                          >
                            <X size={16} aria-hidden="true" />
                          </IconButton>
                        </fieldset>
                      ))}
                      <Button type="button" variant="secondary" onClick={() => addLiftSet(row.id)}>
                        <Plus size={16} aria-hidden="true" /> Add set
                      </Button>
                    </Card>
                  ))}
                  <Button type="button" variant="secondary" onClick={addLiftExercise}>
                    <Plus size={16} aria-hidden="true" /> Add exercise
                  </Button>
                </fieldset>
                {logError && <StatusMessage tone="danger">{logError}</StatusMessage>}
                <Button type="submit" disabled={savingLog}>
                  {savingLog ? 'Saving…' : editingLift ? 'Update lift' : 'Save lift'}
                </Button>
              </form>
            )}

            {logForm === 'mt' && (
              <form className="grid gap-3" noValidate onSubmit={(event) => {
                event.preventDefault();
                if (!savingLog) void handleSaveMuayThai();
              }}>
                <fieldset disabled={savingLog} className="grid min-w-0 grid-cols-2 gap-2">
                  <LogInput label="Duration (min)" type="number" min="1" inputMode="numeric" value={mtDuration} onValueChange={setMtDuration} />
                  <Field label="Session type" className="min-w-0">
                    <Select value={mtType} onChange={(event) => setMtType(event.target.value)} className="px-2">
                      <option value="technical">Technical</option>
                      <option value="sparring">Sparring</option>
                      <option value="conditioning">Conditioning</option>
                    </Select>
                  </Field>
                </fieldset>
                {logError && <StatusMessage tone="danger">{logError}</StatusMessage>}
                <Button type="submit" disabled={savingLog}>{savingLog ? 'Saving…' : 'Save Muay Thai'}</Button>
              </form>
            )}

            {logForm === 'run' && (
              <form className="grid gap-3" noValidate onSubmit={(event) => {
                event.preventDefault();
                if (!savingLog) void handleSaveRun();
              }}>
                <fieldset disabled={savingLog} className="grid min-w-0 grid-cols-2 gap-2">
                  <LogInput label="Distance (mi)" type="number" min="0.01" step="any" inputMode="decimal" value={runDistance} onValueChange={setRunDistance} />
                  <LogInput label="Duration (min)" type="number" min="1" inputMode="numeric" value={runDuration} onValueChange={setRunDuration} />
                </fieldset>
                {logError && <StatusMessage tone="danger">{logError}</StatusMessage>}
                <Button type="submit" disabled={savingLog}>{savingLog ? 'Saving…' : 'Save run'}</Button>
              </form>
            )}
          </Card>
        </div>

        <section className="grid min-w-0 gap-2 md:col-start-1 md:row-start-2">
          <WeeklyMuscleCoverage weeklyMuscleGroups={weeklyMuscleGroups} />
          {weeklyError && <StatusMessage tone="danger">Could not load weekly volume. {weeklyError}</StatusMessage>}
        </section>
      </div>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open, details) => {
          if (open) return;
          if (deleting) {
            details.cancel();
            return;
          }
          setDeleteTarget(null);
        }}
      >
        <AlertDialogBackdrop />
        <AlertDialogContent
          initialFocus="#cancel-delete-activity"
          finalFocus={() => deletedRef.current ? selectedDayRef.current : deleteTriggerRef.current}
        >
          <AlertDialogTitle>Delete activity?</AlertDialogTitle>
          {deleteTarget && (
            <AlertDialogDescription>
              Delete {ACTIVITY_LABEL[deleteTarget.type] || 'activity'} from {ACTIVITY_DATE_FORMAT.format(new Date(`${deleteTarget.date}T12:00:00`))}? This cannot be undone.
            </AlertDialogDescription>
          )}
          {deleteError && <StatusMessage tone="danger">{deleteError}</StatusMessage>}
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialogClose id="cancel-delete-activity" disabled={deleting}>Cancel</AlertDialogClose>
            <Button
              variant="danger-solid"
              data-agent-confirm="Delete this logged activity?"
              disabled={deleting}
              onClick={handleDeleteActivity}
            >
              {deleting ? 'Deleting…' : 'Delete activity'}
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
