import { api } from '../api.js';
import { getWorkoutAccount } from './account.js';
import {
  accountEpoch, broadcastInvalidation, cachedQueries, clearAccount, easternDate, invalidate,
  isAccountEpoch, load, patch, peek, prime, subscribeRemoteInvalidation, sundayWeekStart,
} from './queryCache.js';

const libraryKey = 'exerciseLibrary';
const selectableKey = 'selectableExercises';
const preferenceKey = 'exercisePreferences';
const settingsKey = 'profileSettings';
const rankedPrefix = 'rankedExercises:';
const monthPrefix = 'calendarMonth:';
const logPrefix = 'activityLog:';
const weekPrefix = 'weeklySummary:';
const exerciseDependencies = [selectableKey, `${rankedPrefix}*`];
const metadataWrites = new Map();
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function requireAccount() {
  const account = getWorkoutAccount();
  if (!account) throw new Error('You must be signed in to use workout features.');
  return account;
}

function read(key) {
  return { ...peek(getWorkoutAccount(), key), key };
}

function query(key, method, path, body, options) {
  const account = requireAccount();
  const epoch = accountEpoch(account);
  return load(account, key, ({ signal }) => api.request(method, path, body, { account, epoch, signal }), options);
}

function invalidateQueries(account, patterns) {
  invalidate(account, key => patterns.some(pattern => pattern.endsWith('*')
    ? key.startsWith(pattern.slice(0, -1)) : key === pattern));
  broadcastInvalidation(account, 'queries', patterns);
}

function withConfirmedRow(rows, row, idKey) {
  if (!Array.isArray(rows) || !row?.[idKey]) return undefined;
  return rows.some(item => item[idKey] === row[idKey])
    ? rows.map(item => item[idKey] === row[idKey] ? { ...item, ...row } : item)
    : [row, ...rows];
}

export async function getWorkoutHealth() {
  return api.get('/workout/health', { account: requireAccount() });
}

export const peekExerciseLibrary = () => read(libraryKey);
export const peekSelectableExercises = () => read(selectableKey);
export const peekExercisePreferences = () => read(preferenceKey);
export const peekWorkoutProfileSettings = () => read(settingsKey);
export const peekRankedExercises = ({ timeBudget = null } = {}) => read(`${rankedPrefix}${timeBudget || 'all'}`);

export async function getExerciseLibrary(options) {
  return query(libraryKey, 'GET', '/workout/exercises/detail', null, options);
}

export async function getSelectableExercises(options) {
  return query(selectableKey, 'GET', '/workout/exercises/selectable', null, options);
}

export async function getRankedExercises({ timeBudget = null, ...options } = {}) {
  const search = timeBudget ? `?time_budget=${encodeURIComponent(timeBudget)}` : '';
  return query(`${rankedPrefix}${timeBudget || 'all'}`, 'GET', `/workout/exercises/ranked${search}`, null, options);
}

export async function listExercisePreferences(options) {
  return query(preferenceKey, 'GET', '/workout/exercises/preferences', null, options);
}

export async function getWorkoutProfileSettings(options) {
  return query(settingsKey, 'GET', '/workout/profile/settings', null, options);
}

export function primeBootstrapData(account, bootstrap) {
  if (bootstrap?.settings) prime(account, settingsKey, bootstrap.settings);
}

export const resetWorkoutCaches = clearAccount;
export const invalidateProfileDependentQueries = account => invalidate(
  account, key => key.startsWith(rankedPrefix) || key.startsWith(weekPrefix),
);

async function mutate(method, path, body, onSuccess, account = requireAccount(), epoch = accountEpoch(account)) {
  const response = await api.request(method, path, body, { account, epoch });
  if (isAccountEpoch(account, epoch)) onSuccess(account, response);
  return response;
}

export async function updateExerciseMetadata(exerciseId, payload) {
  const account = requireAccount();
  const epoch = accountEpoch(account);
  const key = JSON.stringify([account, exerciseId]);
  const pending = metadataWrites.get(key);
  const write = (pending ?? Promise.resolve()).catch(() => {}).then(() => {
    if (!isAccountEpoch(account, epoch)) throw new Error('The workout account changed.');
    return mutate('PATCH', `/workout/exercises/${encodeURIComponent(exerciseId)}`, payload, (id, response) => {
      patch(id, libraryKey, rows => withConfirmedRow(rows, response, 'id'));
      broadcastInvalidation(id, 'queries', [libraryKey]);
      invalidateQueries(id, exerciseDependencies);
    }, account, epoch);
  });
  metadataWrites.set(key, write);
  try {
    return await write;
  } finally {
    if (metadataWrites.get(key) === write) metadataWrites.delete(key);
  }
}

export async function createExercise(payload) {
  return mutate('POST', '/workout/exercises', payload, (account, response) => {
    patch(account, libraryKey, rows => withConfirmedRow(rows, response, 'id'));
    broadcastInvalidation(account, 'queries', [libraryKey]);
    invalidateQueries(account, [preferenceKey, ...exerciseDependencies]);
  });
}

export async function updateExercisePreference(exerciseId, isEnabled) {
  const payload = { exercise_id: exerciseId, is_enabled: Boolean(isEnabled) };
  return mutate('PUT', '/workout/exercises/preferences', payload, (account, response) => {
    patch(account, preferenceKey, rows => withConfirmedRow(rows, { ...payload, ...response }, 'exercise_id'));
    broadcastInvalidation(account, 'queries', [preferenceKey]);
    invalidateQueries(account, exerciseDependencies);
  });
}

export async function updateWorkoutProfileSettings(payload) {
  return mutate('PUT', '/workout/profile/settings', payload, (account, response) => {
    prime(account, settingsKey, response);
    broadcastInvalidation(account, 'queries', [settingsKey]);
    invalidateQueries(account, [`${rankedPrefix}*`, `${weekPrefix}*`]);
  });
}

export async function buildSession(payload) {
  return api.post('/workout/session/preview', payload, { account: requireAccount() });
}

export async function getSessionSwapAlternatives(payload) {
  return api.post('/workout/session/swap/alternatives', payload, { account: requireAccount() });
}

export async function applySessionSwap(payload) {
  return api.post('/workout/session/swap/apply', payload, { account: requireAccount() });
}

export async function getActiveWorkoutSession() {
  return api.get('/workout/session/active', { account: requireAccount() });
}

export async function saveActiveWorkoutSession(payload, { account = requireAccount(), ...options } = {}) {
  return api.request('PUT', '/workout/session/active', payload, { account, ...options });
}

export async function clearActiveWorkoutSession(sessionId, { account = requireAccount(), writerId } = {}) {
  const query = new URLSearchParams();
  if (sessionId) query.set('session_id', sessionId);
  if (writerId) query.set('writer_id', writerId);
  return api.request('DELETE', `/workout/session/active?${query}`, null, { account, keepalive: true });
}

export function invalidateWorkoutHistory(account) {
  invalidateActivity(account, [], 'lift');
}

function normalizeDateParam(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return toNaiveLocalDateTime(value).slice(0, 10);
  return String(value);
}

function toNaiveLocalDateTime(value) {
  const date = new Date(value);
  const pad = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function normalizedMonth(year, month) {
  return `${String(Number(year)).padStart(4, '0')}-${String(Number(month)).padStart(2, '0')}`;
}

function monthRange(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const end = new Date(`${month}-01T00:00:00Z`);
  end.setUTCMonth(monthNumber, 0);
  return { year, month: monthNumber, startDate: `${month}-01`, endDate: `${month}-${end.getUTCDate()}` };
}

export function calendarActivityRange(year, month) {
  const { startDate, endDate } = monthRange(normalizedMonth(year, month));
  return { startDate, endDate, limit: null };
}

function logQuery({ activityType = null, limit = 200, startDate = null, endDate = null } = {}) {
  const start = normalizeDateParam(startDate);
  const end = normalizeDateParam(endDate);
  const explicitLimit = limit !== null && limit !== '';
  const boundedLimit = explicitLimit && Number.isFinite(Number(limit))
    ? Math.max(1, Math.min(200, Number(limit))) : null;
  const params = new URLSearchParams();
  if (activityType) params.set('activity_type', activityType);
  if (boundedLimit !== null) params.set('limit', String(boundedLimit));
  if (start && end) {
    params.set('start_date', start);
    params.set('end_date', end);
  }
  return {
    key: `${logPrefix}${activityType || 'all'}:${boundedLimit ?? 'none'}:${start || 'none'}:${end || 'none'}`,
    params, start, end, boundedLimit, activityType,
  };
}

function activityMatches(dates, type, key) {
  if (key.startsWith(logPrefix)) {
    const [rangeType, , start, end] = key.slice(logPrefix.length).split(':');
    if (type && rangeType !== 'all' && rangeType !== type) return false;
    return !dates.length || start === 'none' || dates.some(date => start <= date && date <= end);
  }
  if (key.startsWith(monthPrefix)) {
    return !dates.length || dates.some(date => key === `${monthPrefix}${date.slice(0, 7)}`);
  }
  if (key.startsWith(weekPrefix)) {
    return !dates.length || dates.some(date => key === `${weekPrefix}${sundayWeekStart(date)}`);
  }
  return false;
}

subscribeRemoteInvalidation(({ accountId, scope, keys: [type, ...dates] }) => {
  if (scope === 'activity' && dates.every(date => datePattern.test(date))) {
    invalidate(accountId, key => activityMatches(dates, type, key));
  }
});

function invalidateActivity(account, dates, type, { unknownDate = false, previousType = type, deletedId } = {}) {
  const validDates = unknownDate ? [] : [...new Set(dates.filter(date => typeof date === 'string' && datePattern.test(date)))];
  const rangeType = previousType === type ? type : null;
  const matches = key => activityMatches(validDates, rangeType, key);
  if (deletedId) {
    for (const [key, rows] of cachedQueries(account, key => key.startsWith(logPrefix) && matches(key))) {
      if (Array.isArray(rows) && rows.some(row => row.id === deletedId)) {
        patch(account, key, entries => entries.filter(row => row.id !== deletedId));
      }
    }
  }
  invalidate(account, matches);
  broadcastInvalidation(account, 'activity', [rangeType || '', ...validDates]);
  if (!type || !previousType || type === 'lift' || previousType === 'lift') invalidateQueries(account, exerciseDependencies);
}

function cachedActivity(account, id) {
  for (const [, rows] of cachedQueries(account, key => key.startsWith(logPrefix))) {
    const activity = Array.isArray(rows) && rows.find(row => row.id === id);
    if (activity) return activity;
  }
}

export async function saveSession(payload, { account = requireAccount() } = {}) {
  const epoch = account === getWorkoutAccount() ? accountEpoch(account) : null;
  const path = '/workout/session/complete';
  const response = await api.post(path, payload, { account, epoch }).catch(error => {
    if (error.status !== 405 && !String(error.message).includes('Method Not Allowed')) throw error;
    return api.request('PUT', path, payload, { account, epoch });
  });
  if (isAccountEpoch(account, epoch)) invalidateActivity(account, [response?.date ?? payload.date], 'lift');
  return response;
}

function liftTimes(payload) {
  const date = normalizeDateParam(payload?.date);
  const durationMinutes = Number(payload?.duration_minutes || 0);
  const startedAt = payload?.started_at || `${date}T12:00:00`;
  const finishedAt = payload?.finished_at || toNaiveLocalDateTime(new Date(startedAt).getTime() + durationMinutes * 60_000);
  return { date, durationMinutes, startedAt, finishedAt };
}

export async function logLift(payload) {
  const { date, startedAt, finishedAt } = liftTimes(payload);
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

export async function updateActivity(activityId, payload, previous = cachedActivity(requireAccount(), activityId)) {
  return mutate('PATCH', `/workout/activity/${encodeURIComponent(activityId)}`, payload, (account, response) => {
    const type = response?.activity_type ?? payload?.activity_type;
    invalidateActivity(account, [previous?.date, response?.date ?? normalizeDateParam(payload?.date)], type, {
      unknownDate: !datePattern.test(previous?.date ?? ''),
      previousType: previous?.activity_type ?? previous?.type ?? null,
    });
  });
}

export async function updateLiftActivity(activityId, payload, previous) {
  const { date, durationMinutes, startedAt, finishedAt } = liftTimes(payload);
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
  }, previous);
}

export const peekCalendarMonth = (year, month) => read(`${monthPrefix}${normalizedMonth(year, month)}`);
export const peekWeeklySummary = referenceDate => read(`${weekPrefix}${sundayWeekStart(normalizeDateParam(referenceDate))}`);
export const peekActivityLog = options => read(logQuery(options).key);

export async function getCalendarMonth(year, month, options) {
  const monthKey = normalizedMonth(year, month);
  return query(`${monthPrefix}${monthKey}`, 'POST', '/workout/calendar/month', { year, month }, {
    historical: monthKey < easternDate().slice(0, 7), ...options,
  });
}

export async function getWeeklySummary(referenceDate, options) {
  const date = normalizeDateParam(referenceDate);
  const week = sundayWeekStart(date);
  return query(`${weekPrefix}${week}`, 'POST', '/workout/calendar/weekly-summary', { reference_date: date }, {
    historical: week < sundayWeekStart(easternDate()), ...options,
  });
}

function deriveMonthMarkers(rows, { year, month, endDate }) {
  const byDay = new Map();
  for (const { date, activity_type: type } of rows) {
    if (!type) continue;
    if (!byDay.has(date)) byDay.set(date, new Set());
    byDay.get(date).add(type);
  }
  const lastDay = Number(endDate.slice(-2));
  const prefix = endDate.slice(0, 8);
  return {
    year, month, days: Array.from({ length: lastDay }, (_, index) => {
      const date = `${prefix}${String(index + 1).padStart(2, '0')}`;
      const activities = [...(byDay.get(date) ?? [])];
      const summary = activities.map(type => type.split('_').filter(Boolean)
        .map(word => word[0].toUpperCase() + word.slice(1)).join(' ')).join(', ');
      return { date, activities, summary };
    }),
  };
}

export async function listActivityLog(options = {}) {
  const account = requireAccount();
  const { key, params, start, end, boundedLimit, activityType } = logQuery(options);
  if (Boolean(start) !== Boolean(end)) throw new Error('startDate and endDate must be provided together.');
  const month = start?.slice(0, 7);
  const range = start && datePattern.test(start) && monthRange(month);
  const canDeriveMarkers = !activityType && boundedLimit === null && range
    && start === range.startDate && end === range.endDate;
  const search = params.toString();
  const historical = Boolean(end && end < `${easternDate().slice(0, 7)}-01`);
  const epoch = accountEpoch(account);
  return load(account, key, ({ signal }) => api.get(`/workout/activity/log${search ? `?${search}` : ''}`, { account, epoch, signal }), {
    historical, ...options,
    onStore: canDeriveMarkers ? rows => {
      if (Array.isArray(rows)) prime(account, `${monthPrefix}${month}`, deriveMonthMarkers(rows, range), { historical });
    } : undefined,
  });
}

export async function logMuayThai(payload) {
  return mutate('POST', '/workout/activity/muay-thai', payload, (account, response) => {
    invalidateActivity(account, [response?.date ?? normalizeDateParam(payload?.date)], 'muay_thai');
  });
}

export async function logRun(payload) {
  return mutate('POST', '/workout/activity/run', payload, (account, response) => {
    invalidateActivity(account, [response?.date ?? normalizeDateParam(payload?.date)], 'run');
  });
}

export async function deleteActivity(activityId, previous = cachedActivity(requireAccount(), activityId)) {
  await mutate('DELETE', `/workout/activity/${encodeURIComponent(activityId)}`, null, account => {
    invalidateActivity(account, [previous?.date], previous?.activity_type ?? (previous?.type === 'mt' ? 'muay_thai' : previous?.type), {
      unknownDate: !datePattern.test(previous?.date ?? ''),
      deletedId: activityId,
    });
  });
}

function prefetch(readQuery, fetchQuery) {
  return getWorkoutAccount() && readQuery().stale ? fetchQuery().catch(() => undefined) : Promise.resolve();
}

export const prefetchExerciseLibrary = () => prefetch(peekExerciseLibrary, getExerciseLibrary);
export const prefetchSelectableExercises = () => prefetch(peekSelectableExercises, getSelectableExercises);
export const prefetchExercisePreferences = () => prefetch(peekExercisePreferences, listExercisePreferences);
export const prefetchWorkoutProfileSettings = () => prefetch(peekWorkoutProfileSettings, getWorkoutProfileSettings);
export const prefetchRankedExercises = options => prefetch(() => peekRankedExercises(options), () => getRankedExercises(options));
export const prefetchCalendarMonth = (year, month, options) => prefetch(
  () => peekCalendarMonth(year, month), () => getCalendarMonth(year, month, options),
);
export const prefetchWeeklySummary = date => prefetch(() => peekWeeklySummary(date), () => getWeeklySummary(date));
export const prefetchActivityLog = options => prefetch(() => peekActivityLog(options), () => listActivityLog(options));
