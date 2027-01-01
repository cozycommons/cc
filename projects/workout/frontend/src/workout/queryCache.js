const minute = 60_000;
const staticPolicies = {
  profileSettings: [5, 30],
  exerciseLibrary: [5, 30],
  exercisePreferences: [2, 15],
  selectableExercises: [2, 15],
  rankedExercises: [1, 10],
};
const limits = { calendarMonth: 12, activityLog: 12, weeklySummary: 16 };
const maxStorageSize = 512 * 1024;
const maxStoredQueries = 48;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const eastern = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
const empty = Object.freeze({ data: undefined, updatedAt: null, stale: true, fresh: false, hasData: false });
const accounts = new Map();
const listeners = new Set();
const revalidationListeners = new Set();
const remoteListeners = new Set();
let nextAccountEpoch = 0;
let channel;
let stopListening;

const bucket = key => key.split(':', 1)[0];
const storageKey = id => `workout:${id}:queries:v1`;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validKey = key => typeof key === 'string' && key.length <= 256 && /^[\w:-]+$/.test(key);

export function easternDate(now = Date.now()) {
  return eastern.format(now);
}

export function sundayWeekStart(date) {
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return date;
  day.setUTCDate(day.getUTCDate() - day.getUTCDay());
  return day.toISOString().slice(0, 10);
}

function policy(key, now, options = {}) {
  const scope = bucket(key);
  const easternToday = easternDate(now);
  const [fresh, maxAge] = Object.hasOwn(staticPolicies, scope)
    ? staticPolicies[scope]
    : [options.historical ? 10 : 1, 30];
  return {
    freshMs: options.freshMs ?? fresh * minute,
    maxAgeMs: options.maxAgeMs ?? maxAge * minute,
    persist: options.persist ?? Object.hasOwn(staticPolicies, scope),
    eastDateKey: options.eastDateKey ?? (scope === 'rankedExercises' ? easternToday : null),
  };
}

function isExerciseList(data) {
  return Array.isArray(data) && data.every(row => isRecord(row) && typeof (row.id ?? row.exercise_id) === 'string');
}

function validStoredData(key, data) {
  if (/^rankedExercises:[\w-]+$/.test(key)) return isExerciseList(data);
  switch (key) {
    case 'profileSettings':
      return isRecord(data) && Number.isSafeInteger(data.working_time_per_set_seconds)
        && data.working_time_per_set_seconds > 0 && isRecord(data.weekly_set_targets)
        && Object.values(data.weekly_set_targets).every(value => Number.isSafeInteger(value) && value > 0);
    case 'exerciseLibrary':
    case 'selectableExercises':
      return isExerciseList(data);
    case 'exercisePreferences':
      return Array.isArray(data) && data.every(row => isRecord(row)
        && typeof row.exercise_id === 'string' && typeof row.is_enabled === 'boolean');
    default:
      return false;
  }
}

function readStorage(id) {
  try {
    const raw = sessionStorage.getItem(storageKey(id));
    if (!raw || raw.length > maxStorageSize) return [];
    const envelope = JSON.parse(raw);
    if (!isRecord(envelope) || envelope.version !== 1 || envelope.accountId !== id
      || !isRecord(envelope.entries) || Object.keys(envelope.entries).length > maxStoredQueries) return [];

    const now = Date.now();
    return Object.entries(envelope.entries).flatMap(([key, entry]) => {
      if (!validKey(key) || !isRecord(entry) || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 0
        || entry.updatedAt > now || typeof entry.invalidated !== 'boolean'
        || !Number.isSafeInteger(entry.freshMs) || entry.freshMs < 0
        || !Number.isSafeInteger(entry.maxAgeMs) || entry.maxAgeMs <= 0
        || entry.maxAgeMs > 30 * minute || entry.freshMs > entry.maxAgeMs
        || now - entry.updatedAt >= entry.maxAgeMs || !validStoredData(key, entry.data)
        || (entry.eastDateKey !== null && (typeof entry.eastDateKey !== 'string' || !datePattern.test(entry.eastDateKey)))
        || (bucket(key) === 'rankedExercises' && entry.eastDateKey !== easternDate(now))) return [];
      return [[key, { generation: 0, entry: { ...entry, persist: true } }]];
    });
  } catch {
    return [];
  }
}

function writeStorage(id, account) {
  try {
    const entries = Object.fromEntries([...account.resources]
      .filter(([key, { entry }]) => entry?.persist && validStoredData(key, entry.data))
      .slice(-maxStoredQueries)
      .map(([key, { entry }]) => [key, entry]));
    if (!Object.keys(entries).length) {
      sessionStorage.removeItem(storageKey(id));
      return;
    }
    const raw = JSON.stringify({ version: 1, accountId: id, entries });
    if (raw.length <= maxStorageSize) sessionStorage.setItem(storageKey(id), raw);
    else sessionStorage.removeItem(storageKey(id));
  } catch {}
}

function accountFor(id) {
  let account = accounts.get(id);
  if (!account) {
    account = { epoch: ++nextAccountEpoch, resources: new Map(readStorage(id)) };
    accounts.set(id, account);
  }
  return account;
}

export function accountEpoch(id) {
  return accountFor(id).epoch;
}

export function isAccountEpoch(id, epoch) {
  return typeof epoch === 'number' && accounts.get(id)?.epoch === epoch;
}

function view(entry, now) {
  if (!entry || entry.data === undefined || entry.updatedAt > now || now - entry.updatedAt >= entry.maxAgeMs
    || (entry.eastDateKey && entry.eastDateKey !== easternDate(now))) return empty;
  const fresh = !entry.invalidated && now - entry.updatedAt < entry.freshMs;
  return { data: entry.data, updatedAt: entry.updatedAt, stale: !fresh, fresh, hasData: true };
}

export function peek(id, key) {
  if (!id) return empty;
  const { resources } = accountFor(id);
  const resource = resources.get(key);
  const result = view(resource?.entry, Date.now());
  if (result.hasData && Object.hasOwn(limits, bucket(key))) {
    resources.delete(key);
    resources.set(key, resource);
  }
  return result;
}

export function queryExpiresAt(id, key) {
  const entry = accounts.get(id)?.resources.get(key)?.entry;
  const now = Date.now();
  if (!view(entry, now).hasData) return null;
  const expiresAt = entry.updatedAt + entry.maxAgeMs;
  if (!entry.eastDateKey || easternDate(expiresAt) === entry.eastDateKey) return expiresAt;

  let currentDay = now;
  let nextDay = expiresAt;
  while (nextDay - currentDay > 1) {
    const middle = Math.floor((currentDay + nextDay) / 2);
    if (easternDate(middle) === entry.eastDateKey) currentDay = middle;
    else nextDay = middle;
  }
  return nextDay;
}

function resourceFor(account, key) {
  let resource = account.resources.get(key);
  if (!resource) {
    resource = { generation: 0 };
    account.resources.set(key, resource);
  }
  return resource;
}

function notify(id, matches) {
  for (const listener of listeners) listener(id, matches);
}

function storeEntry(id, key, account, resource, entry) {
  const wasPersisted = resource.entry?.persist;
  resource.entry = entry;
  account.resources.delete(key);
  account.resources.set(key, resource);
  const scope = bucket(key);
  const limit = Object.hasOwn(limits, scope) ? limits[scope] : null;
  let evicted;
  if (limit) {
    const keys = [...account.resources].filter(([name, value]) => bucket(name) === scope && value.entry);
    if (keys.length > limit) {
      evicted = keys[0][0];
      account.resources.delete(evicted);
    }
  }
  if (entry.persist || wasPersisted) writeStorage(id, account);
  notify(id, name => name === key || name === evicted);
}

export function load(id, key, fetcher, options = {}) {
  const { forceRefresh = false, isBackground = false, signal } = options;
  const account = accountFor(id);
  const resource = resourceFor(account, key);
  const epoch = account.epoch;
  const generation = resource.generation;
  const pending = resource.pending;
  if (pending?.generation === generation && !pending.controller?.signal.aborted) {
    if (pending.ownerSignal !== signal) pending.detach?.();
    return pending.promise;
  }
  const cached = peek(id, key);
  if (!forceRefresh && cached.fresh) return Promise.resolve(cached.data);
  if (signal?.aborted) return Promise.reject(signal.reason);

  const request = { generation, ownerSignal: signal };
  if (signal) {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    request.controller = controller;
    request.detach = () => signal.removeEventListener('abort', abort);
  }
  const settings = policy(key, Date.now(), options);
  const isCurrent = () => isAccountEpoch(id, epoch) && account.resources.get(key) === resource
    && resource.generation === generation && !request.controller?.signal.aborted;
  request.promise = Promise.resolve().then(async () => {
    for (;;) {
      const data = await fetcher({ signal: request.controller?.signal, isBackground });
      if (!isCurrent()) return data;
      const now = Date.now();
      if (settings.eastDateKey && key.startsWith('rankedExercises:') && easternDate(now) !== settings.eastDateKey
        && options.eastDateKey === undefined) {
        settings.eastDateKey = easternDate(now);
        continue;
      }
      storeEntry(id, key, account, resource, { ...settings, data, updatedAt: now, invalidated: false });
      if (isCurrent()) options.onStore?.(data);
      return data;
    }
  }).finally(() => {
    request.detach?.();
    if (resource.pending === request) {
      resource.pending = undefined;
      if (!resource.entry && account.resources.get(key) === resource) account.resources.delete(key);
    }
  });
  resource.pending = request;
  return request.promise;
}

export function prime(id, key, data, options) {
  const account = accountFor(id);
  const resource = resourceFor(account, key);
  resource.generation++;
  const now = Date.now();
  storeEntry(id, key, account, resource, { ...policy(key, now, options), data, updatedAt: now, invalidated: false });
  return data;
}

export function patch(id, key, updater, options) {
  const current = peek(id, key);
  const next = updater(current.data);
  if (next === undefined) {
    invalidate(id, key);
    return;
  }
  if (!current.hasData) return prime(id, key, next, options);
  const account = accountFor(id);
  const resource = resourceFor(account, key);
  resource.generation++;
  const settings = options ? policy(key, Date.now(), options) : {};
  storeEntry(id, key, account, resource, { ...resource.entry, ...settings, data: next });
  return next;
}

export function invalidate(id, matcher, { dropData = false } = {}) {
  const matches = typeof matcher === 'function' ? matcher : key => key === matcher;
  const account = accountFor(id);
  let persisted = false;
  for (const [key, resource] of account.resources) {
    if (!matches(key)) continue;
    resource.generation++;
    if (resource.entry?.persist) persisted = true;
    if (dropData) {
      account.resources.delete(key);
    } else if (resource.entry) {
      resource.entry = { ...resource.entry, invalidated: true };
    }
  }
  if (persisted) writeStorage(id, account);
  notify(id, matches);
  for (const listener of revalidationListeners) listener(id, matches);
}

export function clearAccount(id) {
  if (!id) return;
  accounts.delete(id);
  try {
    sessionStorage.removeItem(storageKey(id));
  } catch {}
  notify(id, () => true);
}

export function cachedQueries(id, matches) {
  const account = accounts.get(id);
  if (!account) return [];
  const now = Date.now();
  const results = [];
  for (const [key, { entry }] of account.resources) {
    if (!matches(key)) continue;
    const cached = view(entry, now);
    if (cached.hasData) results.push([key, cached.data]);
  }
  return results;
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeKey(id, key, listener) {
  return subscribe((changedId, matches) => {
    if (changedId === id && matches(key)) listener();
  });
}

function syncChannel() {
  if (channel || typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return channel;
  try {
    channel = new BroadcastChannel('workout-cache-sync');
    channel.onmessage = ({ data }) => {
      if (!isRecord(data) || typeof data.accountId !== 'string' || !accounts.has(data.accountId)
        || typeof data.scope !== 'string' || !Array.isArray(data.keys)
        || data.keys.length > 32 || !data.keys.every(key => typeof key === 'string' && key.length <= 256)) return;
      if (data.scope === 'queries') {
        invalidate(data.accountId, key => data.keys.some(pattern => pattern.endsWith('*')
          ? key.startsWith(pattern.slice(0, -1)) : key === pattern));
      } else {
        for (const listener of remoteListeners) listener(data);
      }
    };
  } catch {}
  return channel;
}

export function broadcastInvalidation(accountId, scope, keys) {
  try {
    syncChannel()?.postMessage({ accountId, scope, keys });
  } catch {}
}

export function subscribeRemoteInvalidation(listener) {
  remoteListeners.add(listener);
  return () => remoteListeners.delete(listener);
}

export function setupRevalidationListeners() {
  syncChannel();
  if (stopListening || typeof window === 'undefined' || typeof document === 'undefined') return;
  const tab = window;
  const page = document;
  let lastRevalidation = -Infinity;
  function refresh() {
    const now = Date.now();
    if (page.visibilityState === 'hidden' || now - lastRevalidation < 15_000) return;
    lastRevalidation = now;
    for (const listener of revalidationListeners) listener();
  }
  page.addEventListener('visibilitychange', refresh);
  tab.addEventListener('focus', refresh);
  tab.addEventListener('online', refresh);
  stopListening = () => {
    page.removeEventListener('visibilitychange', refresh);
    tab.removeEventListener('focus', refresh);
    tab.removeEventListener('online', refresh);
    stopListening = undefined;
  };
}

export function subscribeRevalidate(listener) {
  revalidationListeners.add(listener);
  setupRevalidationListeners();
  return () => {
    revalidationListeners.delete(listener);
    if (!revalidationListeners.size) stopListening?.();
  };
}
