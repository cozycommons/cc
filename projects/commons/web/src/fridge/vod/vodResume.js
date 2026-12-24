export const RESUME_STORAGE_KEY = 'cozy-fridge:resume:v1';
export const SPEED_STORAGE_KEY = 'cozy-fridge:speed';
export const MAX_RESUME_ENTRIES = 200;
export const MIN_SAVE_SECONDS = 15;
export const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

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
  } catch {
    // Storage may be blocked in private browsing or quota-limited contexts.
  }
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
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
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
  writeStorage(RESUME_STORAGE_KEY, JSON.stringify(trimmed));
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
  const store = readResumeStore();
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
  const store = readResumeStore();
  if (!store[libraryId]?.[path]) return;
  delete store[libraryId][path];
  if (Object.keys(store[libraryId]).length === 0) delete store[libraryId];
  persistResumeStore(store);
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

export function listUnfinished(history, libraryIds = []) {
  return libraryIds
    .flatMap((libraryId) => {
      const [latest] = Object.entries(history[libraryId] || {})
        .filter(([, entry]) => !entry.done && entry.t >= MIN_SAVE_SECONDS)
        .sort((a, b) => b[1].at - a[1].at);
      return latest ? [{ libraryId, path: latest[0], ...latest[1] }] : [];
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
