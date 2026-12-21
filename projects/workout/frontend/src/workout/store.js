import { workoutStorageKey } from './account.js';

const KEYS = {
  sessions: 'workout_sessions',
  exerciseOverrides: 'workout_exercise_overrides',
  activityLog: 'workout_activity_log',
  profileSettings: 'workout_profile_settings',
  jayceeMode: 'workout_jaycee_mode',
  darkMode: 'workout_dark_mode',
};

export const DEFAULT_WEEKLY_SET_TARGETS = Object.freeze({
  Chest: 6, Back: 6, Shoulders: 6, Arms: 9,
  Quads: 6, 'Hamstrings & glutes': 6, Calves: 3, Core: 3,
});
export const MUSCLE_GROUPS = Object.keys(DEFAULT_WEEKLY_SET_TARGETS);

export const DEFAULT_WORKOUT_PROFILE_SETTINGS = Object.freeze({
  workingTimePerSetSeconds: 90,
  weeklySetTargets: DEFAULT_WEEKLY_SET_TARGETS,
});
function load(key) {
  try {
    const raw = localStorage.getItem(workoutStorageKey(key));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function save(key, data) {
  try {
    localStorage.setItem(workoutStorageKey(key), JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

// ── Sessions (completed lifts) ──────────────────────────────────

export function getSessions() {
  const seen = new Set();
  const records = load(KEYS.sessions);
  if (!Array.isArray(records)) return [];
  return records.filter(session => {
    if (!session || typeof session !== 'object') return false;
    const key = session.session_id || session.id;
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function saveSession(session) {
  const sessions = getSessions();
  const record = { ...session, id: session.id || crypto.randomUUID(), savedAt: new Date().toISOString() };
  const index = sessions.findIndex(existing => session.session_id
    ? existing.session_id === session.session_id || existing.id === session.session_id
    : existing.id === record.id);
  if (index === -1) sessions.push(record);
  else sessions[index] = record;
  return save(KEYS.sessions, sessions);
}

export function updateSession(id, patch) {
  const sessions = getSessions().map((s) => (s.id === id ? { ...s, ...patch } : s));
  save(KEYS.sessions, sessions);
  return sessions;
}

// ── Activity log (MT, Run) ──────────────────────────────────────

export function getActivityLog() {
  return load(KEYS.activityLog) || [];
}

export function logActivity(entry) {
  const log = getActivityLog();
  log.push({ ...entry, id: entry.id || crypto.randomUUID(), savedAt: new Date().toISOString() });
  save(KEYS.activityLog, log);
  return log;
}

// ── Exercise metadata overrides (EL-03) ─────────────────────────

export function getExerciseOverrides() {
  return load(KEYS.exerciseOverrides) || {};
}

export function setExerciseOverride(exerciseId, patch) {
  const overrides = getExerciseOverrides();
  overrides[exerciseId] = { ...overrides[exerciseId], ...patch };
  save(KEYS.exerciseOverrides, overrides);
  return overrides;
}

export function replaceExerciseOverrides(overrides) {
  const next = overrides || {};
  save(KEYS.exerciseOverrides, next);
  return next;
}

function toPositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.round(parsed);
}

export function normalizeWorkoutProfileSettings(settings) {
  const fallback = DEFAULT_WORKOUT_PROFILE_SETTINGS;
  const source = settings && typeof settings === 'object' ? settings : {};
  const sourceTargets = source.weeklySetTargets && typeof source.weeklySetTargets === 'object'
    ? source.weeklySetTargets
    : {};

  const weeklySetTargets = {};
  for (const muscleGroup of MUSCLE_GROUPS) {
    weeklySetTargets[muscleGroup] = toPositiveInt(
      sourceTargets[muscleGroup],
      DEFAULT_WEEKLY_SET_TARGETS[muscleGroup],
    );
  }

  return {
    workingTimePerSetSeconds: toPositiveInt(
      source.workingTimePerSetSeconds,
      fallback.workingTimePerSetSeconds,
    ),
    weeklySetTargets,
  };
}

export function normalizeBackendWorkoutProfileSettings(settings) {
  return normalizeWorkoutProfileSettings({
    workingTimePerSetSeconds: settings?.working_time_per_set_seconds,
    weeklySetTargets: settings?.weekly_set_targets,
  });
}

export function sameWorkoutProfileSettings(a, b) {
  return a.workingTimePerSetSeconds === b.workingTimePerSetSeconds
    && MUSCLE_GROUPS.every(group => a.weeklySetTargets[group] === b.weeklySetTargets[group]);
}

export function getWorkoutProfileSettings() {
  return normalizeWorkoutProfileSettings(load(KEYS.profileSettings));
}

export function replaceWorkoutProfileSettings(settings) {
  const normalized = normalizeWorkoutProfileSettings(settings);
  save(KEYS.profileSettings, normalized);
  return normalized;
}

// ── Jaycee mode (pink accent theme, on-device display preference) ──

export function getJayceeMode() {
  return load(KEYS.jayceeMode) === true;
}

export function setJayceeMode(enabled) {
  const value = Boolean(enabled);
  save(KEYS.jayceeMode, value);
  return value;
}

// ── Dark mode (on-device display preference) ────────────────────

export function getDarkMode() {
  const stored = load(KEYS.darkMode);
  if (typeof stored === 'boolean') return stored;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

export function setDarkMode(enabled) {
  const value = Boolean(enabled);
  save(KEYS.darkMode, value);
  return value;
}

export function isExerciseEnabled(exerciseId) {
  const overrides = getExerciseOverrides();
  return overrides?.[exerciseId]?.isEnabled !== false;
}

// ── Helpers ─────────────────────────────────────────────────────

/** Get the most recent date a muscle group was trained (from completed sessions). */
export function getMuscleRecency() {
  const sessions = getSessions();
  const recency = {};

  for (const session of sessions) {
    const blocks = session.exercises || session.blocks || [];
    if (!blocks.length || !session.startTime) continue;
    const date = new Date(session.startTime);
    for (const block of blocks) {
      const muscles = [...(block.primaryMuscles || []), ...(block.secondaryMuscles || [])];
      for (const m of muscles) {
        if (!recency[m] || date > new Date(recency[m])) {
          recency[m] = date.toISOString();
        }
      }
    }
  }
  return recency;
}

export function getPatternRecency() {
  const sessions = getSessions();
  const recency = {};

  for (const session of sessions) {
    const blocks = session.exercises || session.blocks || [];
    if (!blocks.length || !session.startTime) continue;
    const date = new Date(session.startTime);
    for (const block of blocks) {
      const pattern = block.movementPattern;
      if (!pattern) continue;
      if (!recency[pattern] || date > new Date(recency[pattern])) {
        recency[pattern] = date.toISOString();
      }
    }
  }
  return recency;
}

/** Weekly sets per muscle group for a given week (Date object for any day in the week). */
export function getWeeklyMuscleSets(weekDate = new Date()) {
  const sessions = getSessions();
  const start = new Date(weekDate);
  start.setDate(start.getDate() - start.getDay()); // Sunday
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);

  const counts = {};
  for (const session of sessions) {
    if (!session.startTime) continue;
    const d = new Date(session.startTime);
    if (d < start || d >= end) continue;
    const blocks = session.exercises || session.blocks || [];
    for (const block of blocks) {
      const muscles = [...(block.primaryMuscles || []), ...(block.secondaryMuscles || [])];
      const sets = block.completedSets || block.targetSets || 0;
      for (const m of muscles) {
        counts[m] = (counts[m] || 0) + sets;
      }
    }
  }
  return counts;
}

/** Get all activities (lifts + MT + runs) for a given month. */
export function getMonthActivities(year, month) {
  const sessions = getSessions();
  const log = getActivityLog();
  const all = [];

  for (const s of sessions) {
    if (!s.startTime) continue;
    const d = new Date(s.startTime);
    if (d.getFullYear() === year && d.getMonth() === month) {
      all.push({ type: 'lift', date: s.startTime, ...s });
    }
  }
  for (const a of log) {
    if (!a.date) continue;
    const d = new Date(a.date);
    if (d.getFullYear() === year && d.getMonth() === month) {
      all.push({ ...a });
    }
  }
  return all;
}
