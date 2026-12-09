import { api } from "../api";
import { getWorkoutAccount } from "./account";


const _calendarMonthCache = new Map();
const _activityLogCache = new Map();
const _weeklySummaryCache = new Map();
const _exerciseLibraryCache = new Map();
const _rankedExerciseCache = new Map();
const _exercisePreferencesCache = new Map();
const _profileSettingsCache = new Map();

function authScopedCacheKey(token) {
  return token;
}

function calendarMonthCacheKey(year, month) {
  const normalizedYear = Number(year);
  const normalizedMonth = String(Number(month)).padStart(2, '0');
  return `${normalizedYear}-${normalizedMonth}`;
}

function activityLogCacheKey(activityType, limit, startDate, endDate) {
  return `${activityType || 'all'}:${limit ?? 'none'}:${startDate || 'none'}:${endDate || 'none'}`;
}

function weeklySummaryCacheKey(referenceDate) {
  return String(referenceDate || '');
}

function normalizeDateParam(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return String(value);
}

function clearAllCalendarCaches() {
  _calendarMonthCache.clear();
  _activityLogCache.clear();
  _weeklySummaryCache.clear();
}
async function requireWorkoutAccessToken() {
  const token = getWorkoutAccount();
  if (!token) {
    throw new Error('You must be signed in to use workout features.');
  }
  return token;
}

export async function getWorkoutHealth() {
  const token = await requireWorkoutAccessToken();
  return api.get("/workout/health", token);
}

export async function getExerciseLibrary({ forceRefresh = false } = {}) {
  const token = await requireWorkoutAccessToken();
  const cacheKey = authScopedCacheKey(token);
  if (!forceRefresh && _exerciseLibraryCache.has(cacheKey)) {
    return _exerciseLibraryCache.get(cacheKey);
  }
  const response = await api.get("/workout/exercises/detail", token);
  _exerciseLibraryCache.set(cacheKey, response);
  return response;
}

export async function getSelectableExercises() {
  const token = await requireWorkoutAccessToken();
  return api.get('/workout/exercises/selectable', token);
}

export async function getRankedExercises({ forceRefresh = false, timeBudget = null } = {}) {
  const token = await requireWorkoutAccessToken();
  const cacheKey = `${authScopedCacheKey(token)}:${timeBudget || "all"}`;
  if (!forceRefresh && _rankedExerciseCache.has(cacheKey)) {
    return _rankedExerciseCache.get(cacheKey);
  }
  const response = await api.get(`/workout/exercises/ranked${timeBudget ? `?time_budget=${encodeURIComponent(timeBudget)}` : ''}`, token);
  _rankedExerciseCache.set(cacheKey, response);
  return response;
}

export async function updateExerciseMetadata(exerciseId, payload) {
  const token = await requireWorkoutAccessToken();
  const response = await api.request('PATCH', `/workout/exercises/${encodeURIComponent(exerciseId)}`, payload, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
  _exerciseLibraryCache.delete(authScopedCacheKey(token));
  for (const key of _rankedExerciseCache.keys()) {
    if (key.startsWith(`${authScopedCacheKey(token)}:`)) _rankedExerciseCache.delete(key);
  }
  return response;
}

export async function createExercise(payload) {
  const token = await requireWorkoutAccessToken();
  const response = await api.post('/workout/exercises', payload, token);
  _exerciseLibraryCache.delete(authScopedCacheKey(token));
  _rankedExerciseCache.delete(authScopedCacheKey(token));
  return response;
}

export async function listExercisePreferences({ forceRefresh = false } = {}) {
  const token = await requireWorkoutAccessToken();
  const cacheKey = authScopedCacheKey(token);
  if (!forceRefresh && _exercisePreferencesCache.has(cacheKey)) {
    return _exercisePreferencesCache.get(cacheKey);
  }
  const response = await api.get('/workout/exercises/preferences', token);
  _exercisePreferencesCache.set(cacheKey, response);
  return response;
}

export async function updateExercisePreference(exerciseId, isEnabled) {
  const token = await requireWorkoutAccessToken();
  const response = await api.request('PUT', '/workout/exercises/preferences', {
    exercise_id: exerciseId,
    is_enabled: Boolean(isEnabled),
  }, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
  const cacheKey = authScopedCacheKey(token);
  const cached = _exercisePreferencesCache.get(cacheKey);
  if (Array.isArray(cached)) {
    let matched = false;
    const updated = cached.map((pref) => {
      if (pref?.exercise_id !== exerciseId) return pref;
      matched = true;
      return { ...pref, is_enabled: Boolean(isEnabled) };
    });
    if (!matched) {
      updated.push({ exercise_id: exerciseId, is_enabled: Boolean(isEnabled) });
    }
    _exercisePreferencesCache.set(cacheKey, updated);
  }
  return response;
}

export async function getWorkoutProfileSettings({ forceRefresh = false } = {}) {
  const token = await requireWorkoutAccessToken();
  const cacheKey = authScopedCacheKey(token);
  if (!forceRefresh && _profileSettingsCache.has(cacheKey)) {
    return _profileSettingsCache.get(cacheKey);
  }
  const response = await api.get('/workout/profile/settings', token);
  _profileSettingsCache.set(cacheKey, response);
  return response;
}

export async function updateWorkoutProfileSettings(payload) {
  const token = await requireWorkoutAccessToken();
  const response = await api.request('PUT', '/workout/profile/settings', payload, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
  const cacheKey = authScopedCacheKey(token);
  _profileSettingsCache.set(cacheKey, response);
  return response;
}

/** @deprecated Use getRankedExercises() and assemble/filter sessions client-side. */
export async function buildSession(payload) {
  const token = await requireWorkoutAccessToken();
  return api.post("/workout/session/preview", payload, token);
}
/** @deprecated Use substitute_group_id from getRankedExercises() for client-side swaps. */
export async function getSessionSwapAlternatives(payload) {
  const token = await requireWorkoutAccessToken();
  return api.post('/workout/session/swap/alternatives', payload, token);
}

/** @deprecated Use substitute_group_id from getRankedExercises() for client-side swaps. */
export async function applySessionSwap(payload) {
  const token = await requireWorkoutAccessToken();
  return api.post('/workout/session/swap/apply', payload, token);
}

export async function getActiveWorkoutSession() {
  const token = await requireWorkoutAccessToken();
  return api.get('/workout/session/active', token);
}

export async function saveActiveWorkoutSession(payload) {
  const token = await requireWorkoutAccessToken();
  return api.request('PUT', '/workout/session/active', payload, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
}

export async function clearActiveWorkoutSession(sessionId = null) {
  const token = await requireWorkoutAccessToken();
  const params = new URLSearchParams();
  if (sessionId) params.set('session_id', String(sessionId));
  const query = params.toString();
  return api.request('DELETE', `/workout/session/active${query ? `?${query}` : ''}`, null, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
}

export async function saveSession(payload) {
  const token = await requireWorkoutAccessToken();
  const request = api.post("/workout/session/complete", payload, token).catch((error) => {
      if (!String(error?.message || '').includes('Method Not Allowed')) {
        throw error;
      }
      return api.request('PUT', '/workout/session/complete', payload, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      });
    });
  return request.then((response) => {
    clearAllCalendarCaches();
    return response;
  });
}

// Format a timestamp as a naive (no timezone) local datetime string, e.g.
// "2026-06-15T12:45:00". The manual lift form sends a naive `started_at`
// (`${date}T12:00:00`), so the derived `finished_at` must stay in the same
// naive/local frame; using `.toISOString()` (UTC) here would mix tz-awareness
// and corrupt the computed duration.
function toNaiveLocalDateTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

export async function logLift(payload) {
  const date = normalizeDateParam(payload?.date);
  const durationMinutes = Number(payload?.duration_minutes || 0);
  const startedAt = payload?.started_at || `${date}T12:00:00`;
  const finishedAt = payload?.finished_at || toNaiveLocalDateTime(
    new Date(startedAt).getTime() + durationMinutes * 60 * 1000,
  );
  return saveSession({
    session_id: payload?.session_id || `manual-lift-${Date.now()}`,
    completed_sets: payload?.completed_sets || [],
    started_at: startedAt,
    finished_at: finishedAt,
    date,
    note: payload?.note || '',
    time_budget: payload?.time_budget || 'low',
  });
}

export async function updateActivity(activityId, payload) {
  const token = await requireWorkoutAccessToken();
  const response = await api.request(
    'PATCH',
    `/workout/activity/${encodeURIComponent(activityId)}`,
    payload,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    },
  );
  // A date edit can move an activity to a different month, so clear all
  // calendar caches rather than just the new date's month.
  clearAllCalendarCaches();
  return response;
}

export async function updateLiftActivity(activityId, payload) {
  const date = normalizeDateParam(payload?.date);
  const durationMinutes = Number(payload?.duration_minutes || 0);
  const startedAt = payload?.started_at || `${date}T12:00:00`;
  const finishedAt = payload?.finished_at || toNaiveLocalDateTime(
    new Date(startedAt).getTime() + durationMinutes * 60 * 1000,
  );
  return updateActivity(activityId, {
    activity_type: 'lift',
    session_id: payload?.session_id || `manual-lift-${Date.now()}`,
    completed_sets: payload?.completed_sets || [],
    started_at: startedAt,
    finished_at: finishedAt,
    start_time: startedAt,
    date,
    note: payload?.note || '',
    duration_minutes: durationMinutes,
  });
}

export async function getCalendarMonth(year, month, { forceRefresh = false } = {}) {
  const token = await requireWorkoutAccessToken();
  const cacheKey = JSON.stringify([authScopedCacheKey(token), calendarMonthCacheKey(year, month)]);
  if (!forceRefresh && _calendarMonthCache.has(cacheKey)) {
    return _calendarMonthCache.get(cacheKey);
  }
  const response = await api.post('/workout/calendar/month', { year, month }, token);
  _calendarMonthCache.set(cacheKey, response);
  return response;
}

export async function getWeeklySummary(referenceDate, { forceRefresh = false } = {}) {
  const token = await requireWorkoutAccessToken();
  const cacheKey = JSON.stringify([authScopedCacheKey(token), weeklySummaryCacheKey(referenceDate)]);
  if (!forceRefresh && _weeklySummaryCache.has(cacheKey)) {
    return _weeklySummaryCache.get(cacheKey);
  }
  const response = await api.post('/workout/calendar/weekly-summary', { reference_date: referenceDate }, token);
  _weeklySummaryCache.set(cacheKey, response);
  return response;
}
export async function listActivityLog({
  activityType = null,
  limit = 200,
  startDate = null,
  endDate = null,
  forceRefresh = false,
} = {}) {
  const token = await requireWorkoutAccessToken();
  const params = new URLSearchParams();
  if (activityType) params.set('activity_type', activityType);
  const normalizedStartDate = normalizeDateParam(startDate);
  const normalizedEndDate = normalizeDateParam(endDate);
  if ((normalizedStartDate && !normalizedEndDate) || (!normalizedStartDate && normalizedEndDate)) {
    throw new Error('startDate and endDate must be provided together.');
  }
  const hasExplicitLimit = limit !== null && limit !== undefined && limit !== '';
  const parsedLimit = hasExplicitLimit ? Number(limit) : NaN;
  const boundedLimit = hasExplicitLimit && Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(200, parsedLimit))
    : null;
  const cacheKey = JSON.stringify([authScopedCacheKey(token), activityLogCacheKey(
    activityType,
    boundedLimit,
    normalizedStartDate,
    normalizedEndDate,
  )]);
  if (!forceRefresh && _activityLogCache.has(cacheKey)) {
    return _activityLogCache.get(cacheKey);
  }
  if (boundedLimit != null) params.set('limit', String(boundedLimit));
  if (normalizedStartDate && normalizedEndDate) {
    params.set('start_date', normalizedStartDate);
    params.set('end_date', normalizedEndDate);
  }
  const query = params.toString();
  const response = await api.get(`/workout/activity/log${query ? `?${query}` : ''}`, token);
  _activityLogCache.set(cacheKey, response);
  return response;
}

export async function logMuayThai(payload) {
  const token = await requireWorkoutAccessToken();
  const response = await api.post('/workout/activity/muay-thai', payload, token);
  clearAllCalendarCaches();
  return response;
}

export async function logRun(payload) {
  const token = await requireWorkoutAccessToken();
  const response = await api.post('/workout/activity/run', payload, token);
  clearAllCalendarCaches();
  return response;
}

export async function deleteActivity(activityId) {
  const token = await requireWorkoutAccessToken();
  await api.request('DELETE', `/workout/activity/${encodeURIComponent(activityId)}`, null, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  clearAllCalendarCaches();
}
