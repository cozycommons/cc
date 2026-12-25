export const RESUME_STORAGE_KEY = 'cozy-fridge:resume:v1';
export const SPEED_STORAGE_KEY = 'cozy-fridge:speed';
export const THEATER_MODE_STORAGE_KEY = 'cozy-fridge:theater-mode';
export const AUTOPLAY_STORAGE_KEY = 'cozy-fridge:autoplay';
export const CAPTIONS_STORAGE_KEY = 'cozy-fridge:captions';
export const MAX_RESUME_ENTRIES = 200;
export const MIN_SAVE_SECONDS = 15;
export const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

let lastRaw = null;
let lastStore = null;

function readStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    // Storage may be blocked in private browsing or quota-limited contexts.
    return false;
  }
}

function cloneStore(store) {
  const copy = Object.create(null);
  for (const libId of Object.keys(store)) {
    copy[libId] = Object.assign(Object.create(null), store[libId]);
  }
  return copy;
}

function validEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const t = Number(entry.t);
  const d = Number(entry.d);
  const at = Number(entry.at);
  const done = Boolean(entry.done);
  if (!Number.isFinite(t) || t < 0 || !Number.isFinite(d) || d <= 0 || !Number.isFinite(at) || at <= 0) {
    return null;
  }
  return { t: done ? 0 : Math.min(t, d), d, at, done };
}

export function readResumeStore() {
  const raw = readStorage(RESUME_STORAGE_KEY);
  if (raw === lastRaw && lastStore) return lastStore;
  if (!raw) {
    lastRaw = raw;
    lastStore = {};
    return lastStore;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    lastRaw = raw;
    lastStore = {};
    return lastStore;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    lastRaw = raw;
    lastStore = {};
    return lastStore;
  }
  const clean = Object.create(null);
  for (const libId of Object.keys(parsed)) {
    const libBucket = parsed[libId];
    if (!libBucket || typeof libBucket !== 'object' || Array.isArray(libBucket)) continue;
    const cleanBucket = Object.create(null);
    let count = 0;
    for (const path of Object.keys(libBucket)) {
      const entry = validEntry(libBucket[path]);
      if (entry) {
        cleanBucket[path] = entry;
        count += 1;
      }
    }
    if (count > 0) clean[libId] = cleanBucket;
  }
  lastRaw = raw;
  lastStore = clean;
  return clean;
}

function persistResumeStore(store) {
  const flat = [];
  for (const libId of Object.keys(store)) {
    const bucket = store[libId];
    for (const path of Object.keys(bucket)) {
      flat.push({ libId, path, entry: bucket[path] });
    }
  }
  flat.sort((a, b) => b.entry.at - a.entry.at);
  const trimmed = Object.create(null);
  for (const item of flat.slice(0, MAX_RESUME_ENTRIES)) {
    if (!trimmed[item.libId]) trimmed[item.libId] = Object.create(null);
    trimmed[item.libId][item.path] = item.entry;
  }
  const serialized = JSON.stringify(trimmed);
  if (writeStorage(RESUME_STORAGE_KEY, serialized)) {
    lastRaw = serialized;
    lastStore = trimmed;
  }
  return trimmed;
}

export function getResume(libraryId, path) {
  if (!libraryId || !path) return null;
  const store = readResumeStore();
  return store[libraryId]?.[path] || null;
}

export function isCompleted(t, d) {
  return Number.isFinite(d) && d > 0 && Number.isFinite(t) && d - t <= Math.min(120, 0.05 * d);
}

export function saveResume(libraryId, path, t, d, now = Date.now()) {
  if (!libraryId || !path || !Number.isFinite(t) || !Number.isFinite(d) || d <= 0) return null;
  const done = isCompleted(t, d);
  if (!done && t < MIN_SAVE_SECONDS) return null;
  const store = cloneStore(readResumeStore());
  if (!store[libraryId]) store[libraryId] = Object.create(null);
  const entry = {
    t: done ? 0 : Math.max(0, Math.floor(t)),
    d: Math.floor(d),
    at: now,
    done,
  };
  store[libraryId][path] = entry;
  persistResumeStore(store);
  return entry;
}

export function clearResume(libraryId, path) {
  if (!libraryId || !path) return;
  const current = readResumeStore();
  if (!current[libraryId]?.[path]) return;
  const store = cloneStore(current);
  delete store[libraryId][path];
  if (Object.keys(store[libraryId]).length === 0) delete store[libraryId];
  persistResumeStore(store);
}

export function markWatched(libraryId, path, duration = 1, now = Date.now()) {
  if (!libraryId || !path) return null;
  const store = cloneStore(readResumeStore());
  if (!store[libraryId]) store[libraryId] = Object.create(null);
  const d = Number.isFinite(duration) && duration > 0 ? Math.max(1, Math.floor(duration)) : 1;
  const entry = { t: 0, d, at: now, done: true };
  store[libraryId][path] = entry;
  persistResumeStore(store);
  return entry;
}

export function toggleWatched(libraryId, path, duration = 1, now = Date.now()) {
  if (!libraryId || !path) return { done: false };
  if (getResume(libraryId, path)?.done) {
    clearResume(libraryId, path);
    return { done: false };
  }
  markWatched(libraryId, path, duration, now);
  return { done: true };
}

export function watchedCount(history, libraryId, paths = []) {
  const total = Array.isArray(paths) ? paths.length : 0;
  const bucket = history?.[libraryId];
  if (!bucket || total === 0) return { watched: 0, total };
  let watched = 0;
  for (const path of paths) {
    if (bucket[path]?.done) watched += 1;
  }
  return { watched, total };
}

export function latestUnfinished(libraryIds = []) {
  const allowed = new Set(libraryIds);
  const store = readResumeStore();
  let best = null;
  for (const libId of Object.keys(store)) {
    if (!allowed.has(libId)) continue;
    const bucket = store[libId];
    for (const path of Object.keys(bucket)) {
      const entry = bucket[path];
      if (entry.done || entry.t < MIN_SAVE_SECONDS) continue;
      if (!best || entry.at > best.at) {
        best = { libraryId: libId, path, ...entry };
      }
    }
  }
  return best;
}

export function listUnfinished(history, libraryIds = [], multiTitleLibraryIds = null) {
  const store = history || {};
  const multi = multiTitleLibraryIds instanceof Set && multiTitleLibraryIds.size > 0
    ? multiTitleLibraryIds
    : null;
  return libraryIds
    .flatMap((libraryId) => {
      const active = Object.entries(store[libraryId] || {})
        .filter(([, entry]) => !entry.done && entry.t >= MIN_SAVE_SECONDS)
        .sort((a, b) => b[1].at - a[1].at);
      if (active.length === 0) return [];
      if (multi && multi.has(libraryId)) {
        return active.map(([path, entry]) => ({ libraryId, path, ...entry }));
      }
      const [latest] = active;
      return [{ libraryId, path: latest[0], ...latest[1] }];
    })
    .sort((a, b) => b.at - a.at);
}

export function libraryResumeSummary(libraryId) {
  if (!libraryId) return null;
  const store = readResumeStore();
  const bucket = store[libraryId];
  if (!bucket) return null;
  let best = null;
  for (const path of Object.keys(bucket)) {
    const entry = bucket[path];
    if (entry.done || entry.t < MIN_SAVE_SECONDS) continue;
    if (!best || entry.at > best.at) {
      best = { path, ...entry };
    }
  }
  return best;
}

export function readPlaybackSpeed() {
  const raw = readStorage(SPEED_STORAGE_KEY);
  const parsed = Number(raw);
  return SPEED_OPTIONS.includes(parsed) ? parsed : 1;
}

export function savePlaybackSpeed(rate) {
  if (!SPEED_OPTIONS.includes(rate)) return;
  writeStorage(SPEED_STORAGE_KEY, String(rate));
}

export function readTheaterMode() {
  return readStorage(THEATER_MODE_STORAGE_KEY) === '1';
}

export function saveTheaterMode(wide) {
  writeStorage(THEATER_MODE_STORAGE_KEY, wide ? '1' : '0');
}

export function readAutoplay() {
  return readStorage(AUTOPLAY_STORAGE_KEY) !== '0';
}

export function saveAutoplay(enabled) {
  writeStorage(AUTOPLAY_STORAGE_KEY, enabled ? '1' : '0');
}

export function readCaptionPref() {
  return readStorage(CAPTIONS_STORAGE_KEY) || '';
}

export function saveCaptionPref(lang) {
  writeStorage(CAPTIONS_STORAGE_KEY, typeof lang === 'string' ? lang : '');
}
