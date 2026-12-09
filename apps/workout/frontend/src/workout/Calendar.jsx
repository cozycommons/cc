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
import { Button } from '../components/jk/Button';
import { Tag } from '../components/jk/Tag';
import { StatusMessage } from '../components/jk/StatusMessage';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const ACTIVITY_STYLE = {
  lift: 'bg-[var(--accent-sky)]',
  mt: 'bg-[var(--accent-clay)]',
  run: 'bg-[var(--accent-moss)]',
};

const ACTIVITY_LABEL = {
  lift: 'Lift',
  mt: 'Muay Thai',
  run: 'Run',
};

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
    id: `manual-set-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    reps: '',
    weight: '',
  };
}

function createManualLiftExercise() {
  return {
    id: `manual-exercise-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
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

function DayCell({ day, activities, isToday, isSelected, onSelect }) {
  if (!day) {
    return <div className="h-12" />;
  }

  const activityTypes = [...new Set(activities.map((item) => item.type))];

  return (
    <button
      type="button"
      onClick={() => onSelect(day)}
      className={`h-12 rounded-[8px] border px-1.5 py-1 text-left cursor-pointer transition focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)] ${
        isSelected
          ? 'border-[var(--ink-950)] bg-[var(--neutral-100)]'
          : isToday
            ? 'border-[var(--neutral-300)] bg-[var(--paper-50)]'
            : 'border-[var(--neutral-200)] bg-[var(--neutral-50)] hover:bg-[var(--paper-50)]'
      }`}
    >
      <div className="text-[12px] leading-none text-[var(--neutral-700)]">{day}</div>
      <div className="mt-1 flex gap-1">
        {activityTypes.map((type) => (
          <span key={type} className={`h-1.5 w-1.5 rounded-full ${ACTIVITY_STYLE[type]}`} />
        ))}
      </div>
    </button>
  );
}

function DayDetail({ activities, onDelete, onEdit }) {
  if (!activities.length) {
    return <div className="rounded-[14px] border border-dashed border-[var(--neutral-300)] p-3 text-[13px] text-[var(--neutral-500)]">Rest day — no activity logged.</div>;
  }

  return (
    <div className="space-y-2">
      {activities.map((item, idx) => (
        <ActivityCard key={item.id || idx} item={item} onDelete={onDelete} onEdit={onEdit} />
      ))}
    </div>
  );
}

function ActivityCard({ item, onDelete, onEdit }) {
  const handleDelete = async () => {
    if (!confirm('Delete this activity?')) return;
    await onDelete(item.id);
  };

  const canEdit = item.type === 'lift' && typeof onEdit === 'function' && !!item.sessionId;

  return (
    <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className={`h-2 w-2 rounded-full ${ACTIVITY_STYLE[item.type]}`} />
          <span className="text-[14px] font-medium">{ACTIVITY_LABEL[item.type]}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {canEdit && (
            <button
              type="button"
              onClick={() => onEdit(item)}
              className="h-6 px-2 rounded-[8px] border border-[var(--neutral-300)] text-[11px] text-[var(--neutral-700)] cursor-pointer"
            >
              Edit
            </button>
          )}
          <button
            type="button"
            onClick={handleDelete}
            className="h-6 px-2 rounded-[8px] border border-[var(--neutral-300)] text-[11px] text-[var(--accent-berry)] cursor-pointer"
          >
            Delete
          </button>
        </div>
      </div>
      {item.type === 'lift' && (
        <>
          <p className="mt-1 text-[12px] text-[var(--neutral-500)]">
            {item.duration ? `~${Math.round(item.duration)} min` : 'Lift session logged'}
          </p>
          {!!item.completedSets?.length && (
            <div className="mt-2 space-y-1.5">
              {groupSetsByExercise(item.completedSets).map((exercise) => (
                <div key={`${item.id}-${exercise.exerciseId}`}>
                  <p className="text-[12px] font-medium text-[var(--neutral-700)]">{exercise.exerciseName}</p>
                  <div className="space-y-0.5">
                    {toExerciseSetLines(exercise.sets).map((line, lineIndex) => (
                      <p key={`${exercise.exerciseId}-line-${lineIndex}`} className="text-[11px] text-[var(--neutral-500)]">
                        {line}
                      </p>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {item.type === 'mt' && (
        <p className="mt-1 text-[12px] text-[var(--neutral-500)]">
          {item.duration ? `${item.duration} min` : ''}{item.sessionType ? ` · ${item.sessionType}` : ''}
        </p>
      )}
      {item.type === 'run' && (
        <p className="mt-1 text-[12px] text-[var(--neutral-500)]">
          {item.distance ? `${item.distance} ${item.distanceUnit === 'km' || item.distanceUnit === 'kilometers' ? 'km' : 'mi'}` : ''}{item.duration ? ` · ${item.duration} min` : ''}
        </p>
      )}
    </div>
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
    <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3">
      <p className="text-[13px] font-medium">Weekly Muscle Coverage</p>
      <div className="mt-2 space-y-1.5">
        {groups.map((group) => {
          const sets = Number(group.sets_logged || 0);
          const target = Number(group.weekly_target ?? WEEKLY_SET_TARGETS[group.muscle_group] ?? 0);
          const pct = target > 0 ? Math.min(100, (sets / target) * 100) : 0;
          const exerciseBreakdown = group.exercise_set_breakdown || [];
          return (
            <div key={group.muscle_group} className="grid grid-cols-[110px_1fr_42px] items-center gap-2">
              <span className="text-[11px] text-[var(--neutral-600)]">{group.muscle_group}</span>
              <div className="relative group">
                <div
                  tabIndex={0}
                  role="progressbar"
                  aria-label={`${group.muscle_group} weekly set coverage`}
                  aria-valuemin={0}
                  aria-valuemax={target}
                  aria-valuenow={Math.min(sets, target)}
                  aria-valuetext={`${sets} of ${target} sets`}
                  className="h-1.5 rounded-full bg-[var(--neutral-200)] overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-[var(--neutral-300)]"
                >
                  <div
                    className={`h-full ${sets < target ? 'bg-[var(--accent-gold-deep)]' : 'bg-[var(--accent-moss)]'}`}
                    style={{
                      width: `${pct}%`,
                      transition: 'width 250ms ease-out',
                    }}
                  />
                </div>
                {!!exerciseBreakdown.length && (
                  <div className="pointer-events-none absolute left-0 top-full z-10 mt-1 min-w-[180px] max-w-[260px] rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] p-2 opacity-0 shadow-[var(--shadow-sm)] transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
                    <p className="jk-mono-label text-[10px] text-[var(--neutral-500)]">{group.muscle_group}</p>
                    <ul className="mt-1 space-y-1">
                      {exerciseBreakdown.map((exercise) => (
                        <li key={`${group.muscle_group}-${exercise.exercise_id}`} className="flex items-center justify-between gap-3 text-[11px]">
                          <span className="text-[var(--neutral-700)]">{exercise.exercise_name}</span>
                          <span className="text-[var(--neutral-600)]">{exercise.sets_logged} set{exercise.sets_logged === 1 ? '' : 's'}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
              <span className="text-[10px] text-right text-[var(--neutral-600)]">{sets}/{target}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function Calendar() {
  const today = useMemo(() => new Date(), []);
  const [viewYear, setViewYear] = useState(today.getFullYear());
  const [viewMonth, setViewMonth] = useState(today.getMonth());
  const [selectedDay, setSelectedDay] = useState(null);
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
  const [editError, setEditError] = useState(null);
  const [monthActivitiesByKey, setMonthActivitiesByKey] = useState({});
  const [activityLog, setActivityLog] = useState([]);
  const [weeklyMuscleGroups, setWeeklyMuscleGroups] = useState([]);
  const [loadingMonth, setLoadingMonth] = useState(false);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [savingLog, setSavingLog] = useState(false);
  const [calendarError, setCalendarError] = useState(null);
  const [detailsError, setDetailsError] = useState(null);
  const [weeklyError, setWeeklyError] = useState(null);
  const [logError, setLogError] = useState(null);
  const prevWeeklyReferenceDateRef = useRef(null);
  const activityLogLoadedMonthKeyRef = useRef(null);
  const prevDetailsRefreshRef = useRef(0);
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

  const loadActivityDetails = useCallback(async ({ forceRefresh = false } = {}) => {
    if (!forceRefresh && activityLogLoadedMonthKeyRef.current === currentMonthKey) return;
    setLoadingDetails(true);
    setDetailsError(null);
    const { startDate, endDate } = getMonthDateRangeIso(viewYear, viewMonth);
    try {
      const activityResponse = await listActivityLog({
        startDate,
        endDate,
        limit: null,
        forceRefresh,
      });
      setActivityLog((activityResponse || []).map(toUiActivity));
      activityLogLoadedMonthKeyRef.current = currentMonthKey;
    } catch (error) {
      setDetailsError(error?.message || 'Failed to load activity details.');
      if (forceRefresh || activityLogLoadedMonthKeyRef.current !== currentMonthKey) {
        setActivityLog([]);
      }
      activityLogLoadedMonthKeyRef.current = null;
    } finally {
      setLoadingDetails(false);
    }
  }, [currentMonthKey, viewMonth, viewYear]);

  useEffect(() => {
    let cancelled = false;

    async function loadMonthData() {
      const hasCachedMonth = Object.prototype.hasOwnProperty.call(monthActivitiesByKey, currentMonthKey);
      setLoadingMonth(!hasCachedMonth);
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
  }, [currentMonthKey, refresh, viewMonth, viewYear]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const forceRefresh = prevDetailsRefreshRef.current !== refresh;
    prevDetailsRefreshRef.current = refresh;
    if (typeof window === 'undefined') {
      loadActivityDetails({ forceRefresh });
      return undefined;
    }
    const load = () => loadActivityDetails({ forceRefresh });
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(load, { timeout: 1200 });
      return () => window.cancelIdleCallback?.(id);
    }

    const id = window.setTimeout(load, 250);
    return () => window.clearTimeout(id);
  }, [currentMonthKey, loadActivityDetails, refresh]);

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

  const selectedActivities = useMemo(() => {
    if (!selectedDay || !selectedDateKey) return [];
    const detailed = activityLog.filter((item) => item.date === selectedDateKey);
    if (detailed.length) return detailed;
    return monthActivitiesByDay[selectedDay] || [];
  }, [selectedDay, selectedDateKey, activityLog, monthActivitiesByDay]);

  useEffect(() => {
    if (selectedDay && activityLogLoadedMonthKeyRef.current !== currentMonthKey) {
      loadActivityDetails();
    }
  }, [currentMonthKey, loadActivityDetails, selectedDay]);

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
          id: `edit-exercise-${exercise.exerciseId}-${Math.random().toString(16).slice(2, 8)}`,
          exerciseId: exercise.exerciseId,
          weightUnit: exercise.sets[0]?.weightUnit || 'lb',
          sets: exercise.sets.map((setEntry, index) => ({
            id: `edit-set-${exercise.exerciseId}-${index}-${Math.random().toString(16).slice(2, 8)}`,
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
      liftFormRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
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

  return (
    <div className="space-y-3">
      <div {...monthSwipeHandlers}>
        <div className="flex items-center justify-between">
          <button
            type="button"
            aria-label="Previous month"
            onClick={goToPreviousMonth}
            className="h-7 w-7 rounded-full border border-[var(--neutral-300)] text-[var(--neutral-700)] cursor-pointer hover:bg-[var(--neutral-100)]"
          >
            ‹
          </button>
          <h2 className="text-[16px] font-semibold">{MONTHS[viewMonth]} {viewYear}</h2>
          <button
            type="button"
            aria-label="Next month"
            onClick={goToNextMonth}
            className="h-7 w-7 rounded-full border border-[var(--neutral-300)] text-[var(--neutral-700)] cursor-pointer hover:bg-[var(--neutral-100)]"
          >
            ›
          </button>
        </div>

        <div className="mt-3 grid grid-cols-7 gap-1">
          {DAYS.map((label) => (
            <div key={label} className="text-center text-[10px] uppercase text-[var(--neutral-500)]">{label}</div>
          ))}
          {cells.map((day, index) => (
            <DayCell
              key={`${String(day)}-${index}`}
              day={day}
              activities={day ? monthActivitiesByDay[day] || [] : []}
              isToday={isCurrentMonth && day === today.getDate()}
              isSelected={selectedDay === day}
              onSelect={setSelectedDay}
            />
          ))}
        </div>
      </div>
      {loadingMonth && <StatusMessage>Loading calendar…</StatusMessage>}
      {calendarError && <StatusMessage tone="danger">Failed to load calendar: {calendarError}</StatusMessage>}

      <p className="jk-mono-label text-[11px] text-[var(--neutral-500)]">Log activity</p>
      <div className="flex gap-2">
        <Tag
          className="flex-1"
          active={logForm === 'lift'}
          onClick={() => { if (logForm === 'lift') { setLogForm(null); return; } openNewLiftForm(); }}
        >
          Lift
        </Tag>
        <Tag
          className="flex-1"
          active={logForm === 'mt'}
          onClick={() => { resetLiftForm(); setLogForm((f) => (f === 'mt' ? null : 'mt')); }}
        >
          Muay Thai
        </Tag>
        <Tag
          className="flex-1"
          active={logForm === 'run'}
          onClick={() => { resetLiftForm(); setLogForm((f) => (f === 'run' ? null : 'run')); }}
        >
          Run
        </Tag>
      </div>

      {logForm === 'lift' && (
        <div ref={liftFormRef} className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[13px] font-medium">{editingLift ? 'Edit Lift' : 'Log Lift'}</p>
            {editingLift && (
              <button
                type="button"
                onClick={() => { resetLiftForm(); setLogForm(null); setLogError(null); }}
                className="h-6 px-2 rounded-[8px] border border-[var(--neutral-300)] text-[11px] text-[var(--neutral-500)] cursor-pointer"
              >
                Cancel
              </button>
            )}
          </div>
          <div className="flex gap-2">
            <input
              type="date"
              value={liftDate}
              onChange={(e) => setLiftDate(e.target.value)}
              className="min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px]"
              aria-label="Workout date"
            />
            <input
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              placeholder="Duration (min)"
              value={liftDuration}
              onChange={(e) => setLiftDuration(e.target.value)}
              className="flex-1 min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
            />
          </div>
          <input
            type="text"
            placeholder="Note (optional)"
            value={liftNote}
            onChange={(e) => setLiftNote(e.target.value)}
            className="w-full h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
          />
          <div className="space-y-2">
            {liftExercises.map((row, index) => (
              <div key={row.id} className="rounded-[8px] border border-[var(--neutral-200)] p-2 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[12px] font-medium text-[var(--neutral-700)]">Exercise {index + 1}</p>
                  <button
                    type="button"
                    onClick={() => removeLiftExercise(row.id)}
                    disabled={liftExercises.length <= 1}
                    className="h-6 px-2 rounded-[8px] border border-[var(--neutral-300)] text-[11px] text-[var(--neutral-500)] cursor-pointer disabled:opacity-40"
                  >
                    Remove
                  </button>
                </div>
                <select
                  value={row.exerciseId}
                  onChange={(e) => updateLiftExercise(row.id, 'exerciseId', e.target.value)}
                  className="w-full h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-2 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
                >
                  <option value="">{loadingExerciseLibrary ? 'Loading exercises…' : 'Select exercise'}</option>
                  {exerciseOptions.map((exercise) => (
                    <option key={exercise.id} value={exercise.id}>{exercise.name}</option>
                  ))}
                </select>
                <div className="space-y-1.5">
                  {row.sets.map((setEntry, setIndex) => (
                    <div key={setEntry.id} className="grid grid-cols-[44px_minmax(0,1fr)_minmax(0,1fr)_28px] items-center gap-2">
                      <span className="text-[11px] text-[var(--neutral-500)]">Set {setIndex + 1}</span>
                      <input
                        type="number"
                        inputMode="numeric"
                        min="1"
                        placeholder="Reps"
                        value={setEntry.reps}
                        onChange={(e) => updateLiftSet(row.id, setEntry.id, 'reps', e.target.value)}
                        className="w-full min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
                      />
                      <input
                        type="number"
                        inputMode="decimal"
                        min="0"
                        step="0.5"
                        placeholder="Weight"
                        value={setEntry.weight}
                        onChange={(e) => updateLiftSet(row.id, setEntry.id, 'weight', e.target.value)}
                        className="w-full min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
                      />
                      <button
                        type="button"
                        onClick={() => removeLiftSet(row.id, setEntry.id)}
                        disabled={row.sets.length <= 1}
                        className="h-8 w-7 rounded-[8px] border border-[var(--neutral-300)] text-[14px] text-[var(--neutral-500)] cursor-pointer disabled:opacity-40"
                        aria-label={`Remove set ${setIndex + 1}`}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <Button variant="secondary" size="sm" className="w-full" onClick={() => addLiftSet(row.id)}>
                    Add Set
                  </Button>
                </div>
              </div>
            ))}
            <Button variant="secondary" size="sm" className="w-full" onClick={addLiftExercise}>
              Add Exercise
            </Button>
          </div>
          <Button disabled={!toPositiveNumber(liftDuration) || savingLog} onClick={handleSaveLift} className="w-full">
            {savingLog ? 'Saving…' : (editingLift ? 'Update' : 'Save')}
          </Button>
        </div>
      )}

      {logForm === 'mt' && (
        <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3 space-y-2">
          <p className="text-[13px] font-medium">Log Muay Thai</p>
          <div className="flex gap-2">
            <input
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              placeholder="Duration (min)"
              value={mtDuration}
              onChange={(e) => setMtDuration(e.target.value)}
              className="flex-1 min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
            />
            <select
              value={mtType}
              onChange={(e) => setMtType(e.target.value)}
              className="min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-2 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
            >
              <option value="technical">Technical</option>
              <option value="sparring">Sparring</option>
              <option value="conditioning">Conditioning</option>
            </select>
          </div>
          <Button disabled={!toPositiveInteger(mtDuration) || savingLog} onClick={handleSaveMuayThai} className="w-full">
            {savingLog ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}

      {logForm === 'run' && (
        <div className="rounded-[14px] border border-[var(--neutral-200)] bg-[var(--neutral-50)] p-3 space-y-2">
          <p className="text-[13px] font-medium">Log Run</p>
          <div className="flex gap-2">
            <input
              type="number"
              min="0.01"
              step="0.01"
              inputMode="decimal"
              placeholder="Distance (mi)"
              value={runDistance}
              onChange={(e) => setRunDistance(e.target.value)}
              className="flex-1 min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
            />
            <input
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              placeholder="Duration (min)"
              value={runDuration}
              onChange={(e) => setRunDuration(e.target.value)}
              className="flex-1 min-w-0 h-9 rounded-[8px] border border-[var(--neutral-300)] bg-[var(--neutral-50)] px-3 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--neutral-300)]"
            />
          </div>
          <Button disabled={!toPositiveNumber(runDistance) || !toPositiveNumber(runDuration) || savingLog} onClick={handleSaveRun} className="w-full">
            {savingLog ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
      {logError && <StatusMessage tone="danger">Failed to save activity: {logError}</StatusMessage>}

      {selectedDay && (
        <div className="space-y-2">
          <p className="jk-mono-label text-[11px] text-[var(--neutral-500)]">
            {new Date(viewYear, viewMonth, selectedDay).toLocaleDateString('en-US', { weekday: 'short' })} · {MONTHS[viewMonth]} {selectedDay}
          </p>
          {loadingDetails && <StatusMessage>Loading session details…</StatusMessage>}
          {detailsError && <StatusMessage tone="danger">Failed to load session details: {detailsError}</StatusMessage>}
          <DayDetail
            activities={selectedActivities}
            onEdit={startEditLift}
            onDelete={async (id) => {
              setEditError(null);
              try {
                await deleteActivity(id);
                setRefresh((r) => r + 1);
              } catch (error) {
                setEditError(error?.message || 'Failed to delete activity');
              }
            }}
          />
          {editError && <StatusMessage tone="danger">{editError}</StatusMessage>}
        </div>
      )}

      <WeeklyMuscleCoverage weeklyMuscleGroups={weeklyMuscleGroups} />
      {weeklyError && <StatusMessage tone="danger">Failed to load weekly summary: {weeklyError}</StatusMessage>}
    </div>
  );
}
