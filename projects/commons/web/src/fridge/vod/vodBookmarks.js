import { cleanText } from './vodManifest.js';

export const BOOKMARKS_STORAGE_KEY = 'cozy-fridge:bookmarks:v1';
export const MAX_BOOKMARKS_PER_VIDEO = 50;
export const MAX_BOOKMARKS_TOTAL = 500;

const MAX_LABEL_LEN = 120;
const MAX_ID_LEN = 80;

let lastRaw = null;
let lastStore = null;
let idCounter = 0;

function readStorage(key) {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function cleanLabel(value) {
  if (typeof value !== 'string') return '';
  return cleanText(value, MAX_LABEL_LEN) || '';
}

function validBookmark(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const id = cleanText(entry.id, MAX_ID_LEN);
  const t = Number(entry.t);
  const at = Number(entry.at);
  if (!id || !Number.isFinite(t) || t < 0 || !Number.isFinite(at) || at <= 0) return null;
  return {
    id,
    t: Math.floor(t),
    label: cleanLabel(entry.label),
    at,
  };
}

function sortByTime(list) {
  return [...list].sort((a, b) => a.t - b.t || a.at - b.at);
}

function readStore() {
  const raw = readStorage(BOOKMARKS_STORAGE_KEY);
  if (raw === lastRaw && lastStore) return lastStore;
  if (!raw) {
    lastRaw = raw;
    lastStore = Object.create(null);
    return lastStore;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    lastRaw = raw;
    lastStore = Object.create(null);
    return lastStore;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    lastRaw = raw;
    lastStore = Object.create(null);
    return lastStore;
  }
  const clean = Object.create(null);
  for (const libId of Object.keys(parsed)) {
    const libBucket = parsed[libId];
    if (!libBucket || typeof libBucket !== 'object' || Array.isArray(libBucket)) continue;
    const cleanBucket = Object.create(null);
    let count = 0;
    for (const path of Object.keys(libBucket)) {
      const rawList = libBucket[path];
      if (!Array.isArray(rawList)) continue;
      const seenIds = new Set();
      const valid = [];
      for (const rawEntry of rawList) {
        const entry = validBookmark(rawEntry);
        if (!entry || seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        valid.push(entry);
      }
      if (valid.length > 0) {
        cleanBucket[path] = sortByTime(valid).slice(0, MAX_BOOKMARKS_PER_VIDEO);
        count += 1;
      }
    }
    if (count > 0) clean[libId] = cleanBucket;
  }
  lastRaw = raw;
  lastStore = clean;
  return clean;
}

function cloneStore(store) {
  const copy = Object.create(null);
  for (const libId of Object.keys(store)) {
    const bucket = Object.create(null);
    for (const path of Object.keys(store[libId])) {
      bucket[path] = store[libId][path].map((item) => ({ ...item }));
    }
    copy[libId] = bucket;
  }
  return copy;
}

function persistStore(store) {
  const flat = [];
  for (const libId of Object.keys(store)) {
    const bucket = store[libId];
    for (const path of Object.keys(bucket)) {
      const capped = [...bucket[path]]
        .sort((a, b) => b.at - a.at)
        .slice(0, MAX_BOOKMARKS_PER_VIDEO);
      for (const entry of capped) {
        flat.push({ libId, path, entry });
      }
    }
  }
  flat.sort((a, b) => b.entry.at - a.entry.at);

  const trimmed = Object.create(null);
  for (const item of flat.slice(0, MAX_BOOKMARKS_TOTAL)) {
    if (!trimmed[item.libId]) trimmed[item.libId] = Object.create(null);
    if (!trimmed[item.libId][item.path]) trimmed[item.libId][item.path] = [];
    trimmed[item.libId][item.path].push(item.entry);
  }
  for (const libId of Object.keys(trimmed)) {
    for (const path of Object.keys(trimmed[libId])) {
      trimmed[libId][path] = sortByTime(trimmed[libId][path]);
    }
  }

  const serialized = JSON.stringify(trimmed);
  if (writeStorage(BOOKMARKS_STORAGE_KEY, serialized)) {
    lastRaw = serialized;
    lastStore = trimmed;
  }
  return trimmed;
}

export function readBookmarks(libraryId, path) {
  if (!libraryId || !path) return [];
  const store = readStore();
  return store[libraryId]?.[path] || [];
}

export function addBookmark(libraryId, path, { t, label } = {}, now = Date.now()) {
  if (!libraryId || !path || !Number.isFinite(t) || t < 0) {
    return { bookmarks: readBookmarks(libraryId, path), created: null };
  }
  const store = cloneStore(readStore());
  if (!store[libraryId]) store[libraryId] = Object.create(null);
  const existing = store[libraryId][path] || [];
  const at = Number.isFinite(now) && now > 0 ? now : Date.now();
  idCounter += 1;
  const created = {
    id: `bm_${at}_${idCounter}`,
    t: Math.floor(t),
    label: cleanLabel(label),
    at,
  };
  store[libraryId][path] = [...existing, created];
  const saved = persistStore(store);
  return { bookmarks: saved[libraryId]?.[path] || [], created };
}

export function renameBookmark(libraryId, path, id, nextLabel) {
  if (!libraryId || !path || !id) return readBookmarks(libraryId, path);
  const current = readStore();
  const list = current[libraryId]?.[path];
  if (!list || !list.some((item) => item.id === id)) return list || [];
  const store = cloneStore(current);
  const cleaned = cleanLabel(nextLabel);
  store[libraryId][path] = store[libraryId][path].map((item) => (
    item.id === id ? { ...item, label: cleaned } : item
  ));
  const saved = persistStore(store);
  return saved[libraryId]?.[path] || [];
}

export function removeBookmark(libraryId, path, id) {
  if (!libraryId || !path || !id) return readBookmarks(libraryId, path);
  const current = readStore();
  const list = current[libraryId]?.[path];
  if (!list || !list.some((item) => item.id === id)) return list || [];
  const store = cloneStore(current);
  const next = store[libraryId][path].filter((item) => item.id !== id);
  if (next.length > 0) {
    store[libraryId][path] = next;
  } else {
    delete store[libraryId][path];
    if (Object.keys(store[libraryId]).length === 0) delete store[libraryId];
  }
  const saved = persistStore(store);
  return saved[libraryId]?.[path] || [];
}
